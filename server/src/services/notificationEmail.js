import { Board, Card, User } from '../models/index.js';
import { mayViewNow } from '../realtime/publish.js';
import { sendInBackground } from './email/emailService.js';
import { assignmentEmail, dueEmail, mentionEmail } from './email/messages.js';
import { defaultFor } from './notificationService.js';
import { logger } from '../utils/logger.js';
import { count } from '../utils/metrics.js';
import { createQuota } from './rateQuotas.js';

// Email for stored notifications, beside publishNotifications (src/realtime/publish.js). Only
// these types send email; every other type (comment, role) sends none.
const MESSAGES = { assignment: assignmentEmail, mention: mentionEmail, due: dueEmail };
export const EMAIL_TYPES = Object.keys(MESSAGES);
// Written by nobody (the due-date reminder job): they have no actor, and must have none.
const ACTORLESS = new Set(['due']);
const hasRightActor = (n) => (ACTORLESS.has(n.type) ? !n.actor : Boolean(n.actor) && String(n.actor) !== String(n.recipient));

const byId = (docs) => new Map(docs.map((doc) => [String(doc._id), doc]));

// Caps on assignment and mention emails (Redis Phase B, step 6), so assigning and unassigning, or
// editing a mention out and back in, cannot flood someone's inbox:
// - one email per recipient, card and type every 10 minutes;
// - 30 a recipient an hour, across cards and both types.
// Due-date reminders are not capped: they are at most once each, and nothing could retry one.
// An email over a cap is skipped; the in-app notification is already saved and delivered, and
// stays. Counted in Redis when it is connected, so every instance shares the caps; in memory
// otherwise, and during an outage (never failClosed: a cap must not stop a card edit or comment).
// Each take is atomic, so the same notification handled twice, or at the same moment by two
// requests, emails once.
const CAPPED = new Set(['assignment', 'mention']);
export const NOTIFICATION_EMAILS_PER_HOUR = 30;
export const NOTIFICATION_EMAIL_COOLDOWN_MS = 10 * 60 * 1000;
export const notificationEmailCooldown = createQuota({ name: 'notification-email-card', limit: 1, windowMs: NOTIFICATION_EMAIL_COOLDOWN_MS });
export const notificationEmailHourly = createQuota({ name: 'notification-email-recipient', limit: NOTIFICATION_EMAILS_PER_HOUR, windowMs: 60 * 60 * 1000 });

function skipped(note, recipientId, reason) {
  count('notifications.email_skipped');
  count(`notifications.email_skipped.${reason}`);
  // The type and the recipient's id only: no address, card or text.
  logger.info('notifications.email_skipped', `A ${note.type} email was skipped (${reason === 'cooldown' ? 'one was sent for this card in the last 10 minutes' : `${NOTIFICATION_EMAILS_PER_HOUR} sent in the last hour`}); the notification itself was delivered.`, { type: note.type, recipientId, reason });
  return false;
}

// Whether this email is within the caps, taking its place in them if so. Never throws: should a
// check itself fail unexpectedly, the email goes out, as it did before the caps.
async function withinCaps(note, recipient, card) {
  if (!CAPPED.has(note.type)) return true;
  const recipientId = String(recipient._id);
  const cardKey = `${recipientId}:${String(card._id)}:${note.type}`;
  try {
    const cooldown = await notificationEmailCooldown.take(cardKey);
    if (!cooldown.allowed) return skipped(note, recipientId, 'cooldown');
    if (!(await notificationEmailHourly.take(recipientId)).allowed) {
      // Nothing was sent for this card after all: its slot goes back to where it was taken.
      await notificationEmailCooldown.give(cooldown.reservation);
      return skipped(note, recipientId, 'hourly');
    }
    return true;
  } catch (error) {
    logger.warn('notifications.email_cap_failed', `Could not check the email caps (${error?.name ?? 'Error'}); sending anyway.`, { type: note.type, recipientId });
    return true;
  }
}

// The saved email choice for this type; one never stored, or not a boolean, is the model's
// default, as GET /api/notifications/preferences shows it.
function wantsEmail(person, type) {
  const value = person.notificationPreferences?.[type]?.email;
  return typeof value === 'boolean' ? value : defaultFor(type, 'email');
}

/**
 * Emails the recipient of each assignment, mention or due-date notification in `notifications`
 * (stored Notification documents; a due-date one has no actor), when:
 * - the person's email preference for that type is on now (read when sending, not when written);
 * - they may still open the board now (mayViewNow: the rule board events and the inbox use), so
 *   someone who lost access since the notification was written is not emailed;
 * - their account is verified, and they are not the person who acted;
 * - the card and board still exist.
 *
 * Who got the notification at all was decided when it was written (in-app preference, board
 * access, never the actor), so there is no email without a notification.
 *
 * Same contract as publishNotifications: call it once the change has committed, for the first
 * successful execution of a request only (repeats return before it, and a failed or rolled-back
 * write never reaches it). It never throws. It resolves once the emails are handed to the
 * transport; delivery itself runs in the background (sendInBackground), so a provider that is
 * slow or refuses never delays or fails the HTTP response, and its failure is logged with a
 * masked address only (emailService.js).
 */
export async function emailNotifications(notifications) {
  const eligible = notifications.filter((n) => MESSAGES[n.type] && n.board && n.card && hasRightActor(n));
  if (!eligible.length) return;
  try {
    const ids = (key) => [...new Set(eligible.filter((n) => n[key]).map((n) => String(n[key])))];
    // Plain stored values (lean), so a preference that is not a boolean is seen as such and gets
    // the default, exactly as GET /api/notifications/preferences reads it; a Mongoose document
    // would turn "no" or 0 into false.
    const lean = { lean: true };
    const [people, cards, boards] = await Promise.all([
      User.find({ _id: { $in: [...ids('recipient'), ...ids('actor')] } }, { name: 1, firstName: 1, email: 1, verified: 1, notificationPreferences: 1 }, lean),
      Card.find({ _id: { $in: ids('card') } }, { displayId: 1, title: 1, board: 1, dueDate: 1, priority: 1 }, lean),
      Board.find({ _id: { $in: ids('board') } }, { name: 1 }, lean),
    ]);
    const users = byId(people);
    const cardsById = byId(cards);
    const boardsById = byId(boards);
    const allowed = new Map(await Promise.all(ids('board').map(async (boardId) => [boardId, await mayViewNow(boardId, ids('recipient'))])));

    // Checked together, so a Redis that answers slowly delays the request by one check, not one per email.
    await Promise.all(eligible.map(async (note) => {
      const recipient = users.get(String(note.recipient));
      const actor = note.actor ? users.get(String(note.actor)) : null;
      const card = cardsById.get(String(note.card));
      const board = boardsById.get(String(note.board));
      if (recipient?.verified !== true || (!actor && !ACTORLESS.has(note.type)) || !card || !board || String(card.board) !== String(board._id)) return;
      if (!allowed.get(String(board._id)).has(String(recipient._id)) || !wantsEmail(recipient, note.type)) return;
      if (!(await withinCaps(note, recipient, card))) return;
      sendInBackground(MESSAGES[note.type]({ recipient, actor, board, card, quote: note.quote, text: note.text }));
    }));
  } catch (error) {
    logger.error('notifications.email_failed', `Could not send notification emails: ${error.message}`);
  }
}
