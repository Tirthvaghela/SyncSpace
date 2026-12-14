import mongoose from 'mongoose';
import { MAX_REMINDER_DAYS } from '../config/reminders.js';
import { DATE_PATTERN } from './constants.js';

const { ObjectId } = mongoose.Schema.Types;

// One due-date reminder for one person: "card X, due on D, reminds person P N days before".
// It exists so each reminder is sent at most once, by one worker, however many server instances
// and scheduler runs there are (src/services/dueReminderService.js):
// - the unique index lets only one worker create it;
// - `lease` and `leaseUntil` let only one worker process it at a time, and another take over
//   once the lease runs out (a crash or restart);
// - `notification` is fixed when it is created and becomes the in-app notification's _id, so
//   the notification can never be written twice, even by two workers.
// Statuses: pending (to be checked and written), notified (in-app written, email not yet handed
// over), sent (finished: handed to the email step, or `reason` why not), skipped (the person may
// not get it: `reason`), expired (its day ended before it was finished).
export const REMINDER_STATUSES = ['pending', 'notified', 'sent', 'skipped', 'expired'];
const day = { type: String, required: true, match: DATE_PATTERN };

const dueReminderSchema = new mongoose.Schema({
  card: { type: ObjectId, ref: 'Card', required: true },
  recipient: { type: ObjectId, ref: 'User', required: true },
  board: { type: ObjectId, ref: 'Board', required: true },
  dueDate: day,
  daysBefore: { type: Number, required: true, min: 0, max: MAX_REMINDER_DAYS, validate: Number.isInteger },
  remindOn: day, // dueDate minus daysBefore: the only day this reminder may be sent
  notification: { type: ObjectId, required: true },
  status: { type: String, enum: REMINDER_STATUSES, default: 'pending' },
  reason: { type: String, default: null, maxlength: 40 },
  lease: { type: String, default: null },
  leaseUntil: { type: Date, default: () => new Date(0) },
  attempts: { type: Number, default: 0, min: 0 },
}, { timestamps: true });

dueReminderSchema.index({ card: 1, recipient: 1, dueDate: 1, daysBefore: 1 }, { unique: true });
dueReminderSchema.index({ remindOn: 1, status: 1, leaseUntil: 1 }); // the work of the day
dueReminderSchema.index({ status: 1, remindOn: 1 }); // ending past days
// Only needed while its day can come round (remindOn is in the past after that); kept a month
// for looking into what was sent, then removed by MongoDB.
dueReminderSchema.index({ createdAt: 1 }, { expireAfterSeconds: 35 * 24 * 60 * 60 });

export const DueReminder = mongoose.model('DueReminder', dueReminderSchema);
