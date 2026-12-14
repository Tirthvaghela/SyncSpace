import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { LEASE_MS, MAX_ATTEMPTS, readReminderConfig } from '../config/reminders.js';
import { Card, DueReminder, List, Notification, User } from '../models/index.js';
import { mayViewNow, publishNotifications } from '../realtime/publish.js';
import { addDays, zonedDateAndHour } from '../utils/calendarDate.js';
import { emailNotifications } from './notificationEmail.js';
import { defaultFor } from './notificationService.js';
import { logger } from '../utils/logger.js';
import { count } from '../utils/metrics.js';

// Due-date reminders: a `due` notification ("TND-127 is due tomorrow"), and its email, for each
// assignee of a card whose due date is a set number of days away (src/config/reminders.js).
//
// When. A reminder N days before the due date belongs to one calendar day, the due date minus N,
// in the configured time zone, from the configured hour. It is sent on that day or not at all:
// a reminder missed because no server ran that day is never sent late, with words that would no
// longer be true, and one whose due date has passed is never sent.
//
// Once. Every step is decided by the database, never by a timer or a lock in one process, so
// any number of runs and server instances may work at once (runDueReminders):
// 1. Creating: one DueReminder per card, person, due date and number of days. Its unique index
//    lets one creation succeed; the others are duplicates and are ignored.
// 2. Claiming: a worker takes a reminder with one atomic update that sets a lease (a random token
//    and an end time). Nobody else can take it until the lease ends, which is how a worker that
//    stopped (a crash, a restart) is replaced. Each later step is a conditional update that
//    names the lease, so a worker that lost its lease changes nothing.
// 3. In-app: the card and the person are checked, then the reminder moves to "notified", and
//    only then is the notification written, so a notification never exists for a reminder that
//    was dropped. Just before writing, the worker renews its lease (proving it still holds the
//    reminder) and checks the day with the clock of that moment. The notification gets the _id
//    fixed when the reminder was created, so a second write of it fails as a duplicate. Only the
//    worker whose write inserted it announces it (notification:new), after reading the reminder
//    again: if another worker dropped it meanwhile, the new notification is removed instead.
// 4. Email: checked once more, then moving the reminder to "sent" decides who hands it to the
//    email pipeline of Phase 16 (notificationEmail.js: email preference, verified account, board
//    access). This is at most once: a server that stops between that move and the handover
//    sends no email, and nothing retries it. There is no email queue.
//
// What is not guaranteed: notification:new is at most once (a worker that stops between writing
// and announcing leaves it in the inbox only); and a worker paused for longer than a whole lease
// between renewing it and writing could still write. Leases are measured with each server's own
// clock, so all instances need clocks kept in time (NTP).

const CARD_GONE = new Set(['card-deleted', 'due-date-changed', 'due-date-removed', 'unassigned', 'archived', 'completed']);

/** The notification's words after the card's id, as the mock writes them ("is due in 3 days"). */
export const reminderText = (daysBefore) => {
  if (daysBefore === 0) return 'is due today';
  if (daysBefore === 1) return 'is due tomorrow';
  return `is due in ${daysBefore} days`;
};

const keyOf = (r) => `${r.card}:${r.recipient}:${r.dueDate}:${r.daysBefore}`;
const onlyDuplicates = (error) => {
  const errors = error?.writeErrors ?? (error?.code === 11000 ? [error] : null);
  return Boolean(errors?.length) && errors.every((e) => (e.code ?? e.err?.code) === 11000);
};
// The saved in-app choice for due dates; one never stored, or not a boolean, is the default (on).
const wantsInApp = (person) => {
  const value = person.notificationPreferences?.due?.inApp;
  return typeof value === 'boolean' ? value : defaultFor('due', 'inApp');
};

// Cards still open (their list exists, is not archived and is not a "done" list).
async function openCards(cards) {
  const lists = await List.find({ _id: { $in: [...new Set(cards.map((c) => String(c.list)))] } }, { archived: 1, stage: 1 }).lean();
  const open = new Set(lists.filter((l) => !l.archived && l.stage !== 'done').map((l) => String(l._id)));
  return cards.filter((c) => open.has(String(c.list)));
}

// Step 1: today's reminders that do not exist yet, for every assignee of every open card due
// one of the configured numbers of days from today. Whether each person may get one is decided
// when it is processed, so it is checked as late as possible.
async function createReminders(today, days) {
  const daysBefore = new Map(days.map((n) => [addDays(today, n), n]));
  // `$type: 'string'` matches the same cards ($in lists date strings) and lets MongoDB use a
  // partial index on dueDate that leaves out cards with none, if one is added to Card (README).
  const due = await Card.find({ dueDate: { $in: [...daysBefore.keys()], $type: 'string' }, 'assignees.0': { $exists: true } }, { board: 1, list: 1, dueDate: 1, assignees: 1 }).lean();
  if (!due.length) return 0;
  const cards = await openCards(due);
  const existing = new Set((await DueReminder.find({ remindOn: today, card: { $in: cards.map((c) => c._id) } }, { card: 1, recipient: 1, dueDate: 1, daysBefore: 1 }).lean()).map(keyOf));
  const fresh = cards.flatMap((card) => card.assignees.map((recipient) => ({
    card: card._id, recipient, board: card.board, dueDate: card.dueDate, daysBefore: daysBefore.get(card.dueDate),
    remindOn: today, notification: new mongoose.Types.ObjectId(),
  }))).filter((r) => !existing.has(keyOf(r)));
  if (!fresh.length) return 0;
  try {
    return (await DueReminder.insertMany(fresh, { ordered: false })).length;
  } catch (error) {
    // Another run or instance created some of them first: theirs stand.
    if (!onlyDuplicates(error)) throw error;
    return error.insertedDocs?.length ?? 0;
  }
}

// Whether this reminder may still reach this person now. `{ card }` if so, else `{ reason }`.
async function check(reminder, today) {
  if (reminder.remindOn !== today) return { reason: 'day-passed' };
  const card = await Card.findById(reminder.card, { board: 1, list: 1, dueDate: 1, assignees: 1 }).lean();
  if (!card) return { reason: 'card-deleted' };
  if (card.dueDate !== reminder.dueDate) return { reason: card.dueDate ? 'due-date-changed' : 'due-date-removed' };
  if (!card.assignees.some((id) => String(id) === String(reminder.recipient))) return { reason: 'unassigned' };
  const list = await List.findById(card.list, { archived: 1, stage: 1 }).lean();
  if (!list || list.archived) return { reason: 'archived' };
  if (list.stage === 'done') return { reason: 'completed' };
  const person = await User.findById(reminder.recipient, { notificationPreferences: 1 }).lean();
  if (!person) return { reason: 'no-account' };
  if (!wantsInApp(person)) return { reason: 'preference' };
  // The inbox's rule: a member of the board's workspace with it active; a Viewer only if shared.
  if (!(await mayViewNow(card.board, [reminder.recipient])).has(String(reminder.recipient))) return { reason: 'no-access' };
  return { card };
}

// Written once whoever writes it: the _id was fixed when the reminder was created. `inserted`
// says whether this call wrote it (false: another worker had).
async function writeNotification(reminder, card) {
  try {
    const note = await Notification.create({
      _id: reminder.notification, recipient: reminder.recipient, type: 'due', actor: null, board: card.board, card: card._id, text: reminderText(reminder.daysBefore),
    });
    return { note, inserted: true };
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const written = await Notification.findById(reminder.notification);
    if (!written) throw error;
    return { note: written, inserted: false };
  }
}

// A pending reminder that may not be sent. If the card changed (completed, archived, deleted, a
// new or no due date, the person unassigned), it is removed: step 1 makes it again only if the
// card is open, due that day and assigned to them once more. If the person may not get it
// (preference, access, account), it is kept as skipped, so it is not made again every minute.
// No notification exists for a pending reminder (it is written after "notified"); one left by
// the Phase 18 order (written before) is removed too.
async function setAside(reminder, mine, reason) {
  const result = CARD_GONE.has(reason)
    ? await DueReminder.deleteOne({ ...mine, status: 'pending' })
    : await DueReminder.updateOne({ ...mine, status: 'pending' }, { $set: { status: reason === 'day-passed' ? 'expired' : 'skipped', reason } });
  if (!(result.deletedCount || result.modifiedCount)) return 'lost';
  await Notification.deleteOne({ _id: reminder.notification });
  return CARD_GONE.has(reason) ? 'removed' : 'skipped';
}

// Step 4: "sent", conditional on the lease, decides who hands the email over (at most once).
// With a reason, it is finished without email ("expired" if its day has passed).
async function finish(reminder, mine, reason) {
  const status = reason === 'day-passed' ? 'expired' : 'sent';
  const finished = await DueReminder.updateOne({ ...mine, status: 'notified' }, { $set: { status, reason: reason ?? null, lease: null } });
  if (!finished.modifiedCount) return 'lost';
  if (!reason) {
    const note = await Notification.findById(reminder.notification);
    if (note) await emailNotifications([note]); // never throws; delivery runs in the background
  }
  return status === 'expired' ? 'expired' : 'sent';
}

// Steps 3 and 4 for one claimed reminder. Resolves with what happened to it.
async function processReminder(reminder, lease, { clock, config }) {
  const mine = { _id: reminder._id, lease };
  const today = () => zonedDateAndHour(clock(), config.timeZone).date;

  let verdict = await check(reminder, today());
  if (reminder.status === 'pending') {
    if (verdict.reason) return setAside(reminder, mine, verdict.reason);
    const moved = await DueReminder.updateOne({ ...mine, status: 'pending' }, { $set: { status: 'notified' } });
    if (!moved.modifiedCount) return 'lost';
  } else if (verdict.reason) {
    return finish(reminder, mine, verdict.reason); // taken over after "notified", no longer due
  }

  // Still ours, with a whole lease ahead for the write; and still its day, by the clock now.
  const now = clock();
  const held = await DueReminder.updateOne({ ...mine, status: 'notified' }, { $set: { leaseUntil: new Date(now.getTime() + LEASE_MS) } });
  if (!held.matchedCount) return 'lost';
  if (zonedDateAndHour(now, config.timeZone).date !== reminder.remindOn) return finish(reminder, mine, 'day-passed');

  const { note, inserted } = await writeNotification(reminder, verdict.card);
  if (inserted) {
    // Announced by the one worker that wrote it, unless the reminder was dropped meanwhile by a
    // worker that took over (finished with a reason, or expired): then it goes again, unseen.
    const current = await DueReminder.findById(reminder._id, { status: 1, reason: 1 }).lean();
    if (!current || current.status === 'expired' || (current.status === 'sent' && current.reason)) {
      await Notification.deleteOne({ _id: reminder.notification });
      return 'lost';
    }
    await publishNotifications([note]); // to the person's user room; never throws
  }

  // Checked once more, just before the email.
  verdict = await check(reminder, today());
  return finish(reminder, mine, verdict.reason);
}

/**
 * One pass of the due-date reminder job: ends the reminders of past days, creates today's (from
 * the configured hour), then claims and processes them one at a time until none is left that
 * this worker may take. Safe to run at any time, as often as wanted, from any number of server
 * instances at once. Resolves with counts:
 * `{ today, expired, created, sent, skipped, removed, lost, failed }`. A reminder that throws is
 * logged (its id only) and left with its lease, so it is tried again once the lease ends, up to
 * MAX_ATTEMPTS times on its day.
 *
 * `clock` returns the current time; `worker` names this process in leases.
 */
export async function runDueReminders({ config = readReminderConfig(), clock = () => new Date(), worker = randomUUID() } = {}) {
  const { date: today, hour } = zonedDateAndHour(clock(), config.timeZone);
  const summary = { today, expired: 0, created: 0, sent: 0, skipped: 0, removed: 0, lost: 0, failed: 0 };

  // A reminder not finished on its own day would now be late: it is ended, not sent. One a live
  // worker still holds is left to it (that worker sees the day has passed and ends it itself),
  // and is ended here by a later run once the lease has run out.
  summary.expired = (await DueReminder.updateMany(
    { status: { $in: ['pending', 'notified'] }, remindOn: { $lt: today }, leaseUntil: { $lte: clock() } },
    { $set: { status: 'expired', reason: 'day-passed', lease: null } },
  )).modifiedCount;

  if (hour >= config.hour) summary.created = await createReminders(today, config.days);

  for (;;) {
    const now = clock();
    const lease = `${worker}:${randomUUID()}`;
    const reminder = await DueReminder.findOneAndUpdate(
      { remindOn: today, status: { $in: ['pending', 'notified'] }, leaseUntil: { $lte: now }, attempts: { $lt: MAX_ATTEMPTS } },
      { $set: { lease, leaseUntil: new Date(now.getTime() + LEASE_MS) }, $inc: { attempts: 1 } },
      { sort: { _id: 1 }, returnDocument: 'after', lean: true },
    );
    if (!reminder) break;
    try {
      summary[await processReminder(reminder, lease, { clock, config })] += 1;
    } catch (error) {
      summary.failed += 1;
      count('reminders.failures');
      logger.error('reminders.send_failed', `Due-date reminder ${reminder._id} failed (attempt ${reminder.attempts} of ${MAX_ATTEMPTS}): ${error.message}`);
    }
  }
  return summary;
}
