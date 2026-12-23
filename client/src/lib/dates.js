import { differenceInCalendarDays, endOfWeek, format, parseISO } from 'date-fns';
import { USE_MOCKS } from './config.js';

// The seed data is written for this date, so mock mode pins it.
const MOCK_TODAY = '2026-12-01';

export const todayISO = () => (USE_MOCKS ? MOCK_TODAY : format(new Date(), 'yyyy-MM-dd'));
export const weekEndISO = () => format(endOfWeek(parseISO(todayISO()), { weekStartsOn: 1 }), 'yyyy-MM-dd');
export const shortDate = (iso) => (iso ? format(parseISO(iso), 'MMM d') : '');
// The local calendar day of a moment such as "2026-12-04T19:30:00.000Z" (not its UTC date).
export const dayOf = (iso) => format(parseISO(iso), 'yyyy-MM-dd');
export const longDate = (iso) => (iso ? format(parseISO(iso), 'MMM d, yyyy') : 'No due date');
export const daysUntil = (iso) => differenceInCalendarDays(parseISO(iso), parseISO(todayISO()));
export const addDaysISO = (iso, n) => {
  const date = parseISO(iso);
  date.setDate(date.getDate() + n);
  return format(date, 'yyyy-MM-dd');
};
export const isOverdue = (card) => Boolean(card.dueDate) && !card.done && card.dueDate < todayISO();
export const isDueThisWeek = (card) => Boolean(card.dueDate) && card.dueDate <= weekEndISO();

export function timeLabel(iso) {
  const date = parseISO(iso);
  const days = differenceInCalendarDays(parseISO(todayISO()), date);
  if (days <= 0) return format(date, 'HH:mm');
  return days === 1 ? 'Yesterday' : format(date, 'MMM d');
}
export const stamp = (iso) => format(parseISO(iso), 'MMM d, HH:mm');
export const longToday = () => format(parseISO(todayISO()), 'EEEE, MMM d');
