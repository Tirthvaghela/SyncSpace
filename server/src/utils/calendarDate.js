// Calendar dates ("2026-12-04", as cards store them) and the instant they correspond to in a
// time zone. Only Intl, which Node ships with full time zone data; no date library.

const DAY_MS = 24 * 60 * 60 * 1000;

/** The calendar date and the hour (0 to 23) that `instant` is in `timeZone`. */
export function zonedDateAndHour(instant, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant).map(({ type, value }) => [type, value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) % 24 };
}

/** `date` moved by `days` calendar days (negative for earlier). Calendar dates have no time, so no DST. */
export const addDays = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
