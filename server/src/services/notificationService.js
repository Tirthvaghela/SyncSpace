import { NOTIFICATION_TYPES } from '../models/constants.js';
import { Card, Notification, User } from '../models/index.js';
import { HttpError } from '../utils/httpError.js';
import { PREFERENCE_CHANNELS } from '../validators/notification.js';
import { visibleBoardIds } from './boardService.js';

// The inbox keeps the latest ones; older notifications are not shown anywhere yet.
export const MAX_NOTIFICATIONS = 100;

// The notifications this person sees: their own, and about a board only while they may open
// it. Listing, marking one and marking all use the same rule.
async function visibleToMe(user) {
  let boards = [];
  try {
    boards = await visibleBoardIds(user);
  } catch (error) {
    if (error.status !== 403) throw error; // no active workspace: only board-free ones
  }
  return { recipient: user._id, $or: [{ board: null }, { board: { $in: boards } }] };
}

export async function publicNotifications(items) {
  const cards = await Card.find({ _id: { $in: items.map((n) => n.card).filter(Boolean) } }, { displayId: 1 });
  const displayIds = new Map(cards.map((c) => [String(c._id), c.displayId]));
  return items.map((n) => ({
    id: String(n._id),
    userId: String(n.recipient),
    type: n.type,
    actorId: n.actor ? String(n.actor) : null,
    boardId: n.board ? String(n.board) : null,
    cardId: n.card ? displayIds.get(String(n.card)) ?? null : null,
    text: n.text,
    quote: n.quote,
    createdAt: n.createdAt.toISOString(),
    read: n.read,
  }));
}

/**
 * GET /api/notifications: the signed-in person's own notifications, newest first, in the
 * mock's shape. A notification about a board is shown only while the person may still open that board, so
 * losing access also hides what it said; ones about no board (workspace events) always show.
 */
export async function listNotifications(user) {
  const items = await Notification.find(await visibleToMe(user)).sort({ createdAt: -1, _id: -1 }).limit(MAX_NOTIFICATIONS);
  return publicNotifications(items);
}

/**
 * PATCH /api/notifications/:id: sets `read` on one of the person's notifications and resolves
 * with it, in the listing's shape, as the mock does. Someone else's notification, one the
 * person can no longer see, an unknown id and a malformed one are all "not found".
 */
export async function setNotificationRead(user, id, read) {
  const item = typeof id === 'string' && /^[a-f0-9]{24}$/.test(id)
    ? await Notification.findOneAndUpdate({ ...(await visibleToMe(user)), _id: id }, { $set: { read } }, { returnDocument: 'after' })
    : null;
  if (!item) throw new HttpError(404, 'Notification not found.');
  return (await publicNotifications([item]))[0];
}

/** POST /api/notifications/read-all: marks every notification the person sees as read. Resolves with null. */
export async function markAllRead(user) {
  await Notification.updateMany({ ...(await visibleToMe(user)), read: false }, { $set: { read: true } });
  return null;
}

// ---------- GET and PUT /api/notifications/preferences ----------

const SESSION_ENDED = 'Your session has ended. Log in again.';
// The User model's defaults, which match the mock's defaultPreferences().
export const defaultFor = (type, channel) => User.schema.path(`notificationPreferences.${type}.${channel}`).defaultValue;

/**
 * GET /api/notifications/preferences: the signed-in person's own preferences, as
 * `{ [type]: { inApp, email } }` for the five types. A type or channel that was never stored
 * gets the model's default, as the mock answers with its defaults before the first save.
 */
export async function getPreferences(user) {
  const stored = await User.findById(user._id, { notificationPreferences: 1 }).lean();
  if (!stored) throw new HttpError(401, SESSION_ENDED);
  return Object.fromEntries(NOTIFICATION_TYPES.map((type) => [type, Object.fromEntries(PREFERENCE_CHANNELS.map((channel) => {
    const value = stored.notificationPreferences?.[type]?.[channel];
    return [channel, typeof value === 'boolean' ? value : defaultFor(type, channel)];
  }))]));
}

/**
 * PUT /api/notifications/preferences: replaces the signed-in person's preferences with
 * `preferences` (all five types, both channels, from readPreferences) and resolves with them.
 * Only `notificationPreferences` is written. The email channel is used for assignment, mention
 * and due-date notifications (notificationEmail.js); the other types send no email yet.
 */
export async function savePreferences(user, preferences) {
  const { matchedCount } = await User.updateOne({ _id: user._id }, { $set: { notificationPreferences: preferences } });
  if (!matchedCount) throw new HttpError(401, SESSION_ENDED);
  return preferences;
}
