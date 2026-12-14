// Due-date reminders (src/services/dueReminderService.js). A card's due date is a calendar date
// with no time or time zone ("2026-12-04"), so "how many days until it is due" needs one agreed
// time zone; every server instance must use the same settings.
//
// Defaults: reminders 3 days before, 1 day before and on the due date, each from 08:00 in UTC.
// Optional settings, read once at startup (src/server.js refuses to start on an unusable value):
// - DUE_REMINDER_DAYS: days before the due date, comma-separated, such as "3,1,0" (0 = the day).
// - DUE_REMINDER_HOUR: the hour of the day, 0 to 23, from which a day's reminders are sent.
// - DUE_REMINDER_TIME_ZONE: an IANA time zone, such as "Asia/Kolkata".

export const DEFAULT_REMINDER_DAYS = Object.freeze([3, 1, 0]);
export const DEFAULT_REMINDER_HOUR = 8;
export const DEFAULT_REMINDER_TIME_ZONE = 'UTC';
export const MAX_REMINDER_DAYS = 30; // the furthest ahead a reminder may be
export const MAX_REMINDERS = 5; // how many reminders one due date may have

// How often each instance looks for reminders to send. Any instance may send any reminder: the
// database decides who does (see the service), so a shorter interval only means less delay.
export const SCAN_INTERVAL_MS = 60_000;
// How long a worker owns a reminder it claimed. A worker that stops (a crash, a restart) loses it
// after this, and another worker takes over.
export const LEASE_MS = 2 * 60_000;
// Attempts per reminder; one that keeps failing is left and expires at the end of its day.
export const MAX_ATTEMPTS = 5;

function readDays(value) {
  if (value === undefined || value.trim() === '') return [...DEFAULT_REMINDER_DAYS];
  const parts = value.split(',').map((part) => part.trim());
  const days = parts.map((part) => (/^\d{1,2}$/.test(part) ? Number(part) : NaN));
  if (days.some((day) => !Number.isInteger(day) || day > MAX_REMINDER_DAYS) || new Set(days).size !== days.length || days.length > MAX_REMINDERS) {
    throw new Error(`DUE_REMINDER_DAYS must be up to ${MAX_REMINDERS} different whole numbers of days from 0 to ${MAX_REMINDER_DAYS}, separated by commas, such as "3,1,0".`);
  }
  return days.sort((a, b) => b - a);
}

function readHour(value) {
  if (value === undefined || value.trim() === '') return DEFAULT_REMINDER_HOUR;
  const hour = /^\d{1,2}$/.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!Number.isInteger(hour) || hour > 23) throw new Error('DUE_REMINDER_HOUR must be a whole hour from 0 to 23.');
  return hour;
}

// "UTC" or an Area/Location name. Abbreviations such as "IST" are refused even where Intl knows
// one: they are ambiguous (India, Ireland, Israel).
const ZONE_NAME = /^(UTC|[A-Za-z]+(\/[A-Za-z0-9_+-]+)+)$/;

function readTimeZone(value) {
  if (value === undefined || value.trim() === '') return DEFAULT_REMINDER_TIME_ZONE;
  const zone = value.trim();
  const problem = new Error('DUE_REMINDER_TIME_ZONE must be an IANA time zone, such as "UTC" or "Asia/Kolkata".');
  if (!ZONE_NAME.test(zone)) throw problem;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone }); // throws a RangeError for an unknown zone
  } catch {
    throw problem;
  }
  return zone; // as written: Intl may report an older alias ("Asia/Calcutta")
}

/** `{ days, hour, timeZone }` from `env`, checked. Throws an Error naming the unusable setting. */
export function readReminderConfig(env = process.env) {
  return Object.freeze({
    days: Object.freeze(readDays(env.DUE_REMINDER_DAYS)),
    hour: readHour(env.DUE_REMINDER_HOUR),
    timeZone: readTimeZone(env.DUE_REMINDER_TIME_ZONE),
  });
}

/** For the startup log: "3, 1 and 0 days before the due date, from 08:00 UTC". */
export function describeReminderConfig({ days, hour, timeZone }) {
  const list = days.length > 1 ? `${days.slice(0, -1).join(', ')} and ${days.at(-1)}` : String(days[0]);
  return `${list} days before the due date, from ${String(hour).padStart(2, '0')}:00 ${timeZone}`;
}
