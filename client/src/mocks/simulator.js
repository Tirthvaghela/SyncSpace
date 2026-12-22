import { addDaysISO } from '../lib/dates.js';
import { byPosition } from '../lib/fractional.js';
import { receive } from './broadcast.js';
import { useMockControl } from './control.js';
import { readDb } from './db.js';
import { handle } from './server.js';

const BOARD = 'sprint-4';
const ORDER = ['todo', 'doing', 'review', 'done'];
const TEAM = ['pa', 'at', 'tv', 'mc'];

// Where each simulated teammate is. Real tabs send their own presence.
const PRESENCE = [
  ['at', { boardId: BOARD, cardId: 'TND-150', location: 'Viewing TND-150' }],
  ['tv', { boardId: BOARD, cardId: null, location: 'On Sprint 4 · Real-time core' }],
  ['pa', { boardId: BOARD, cardId: null, location: 'On Sprint 4 · Real-time core' }],
  ['mc', { boardId: BOARD, cardId: 'TND-142', location: 'Viewing TND-142' }],
];
export const sendPresence = () => PRESENCE.forEach(([userId, place]) => receive('presence:update', { userId, tabId: `sim-${userId}`, ...place }));

export function teammateMove() {
  const db = readDb();
  const userId = TEAM[Math.floor(Math.random() * TEAM.length)];
  const open = db.cards.filter((c) => c.boardId === BOARD && ORDER.slice(0, 3).includes(c.listId));
  const own = open.filter((c) => c.assigneeIds.includes(userId));
  const pool = own.length ? own : open;
  if (!pool.length) return;
  const card = pool[Math.floor(Math.random() * pool.length)];
  const listId = ORDER[ORDER.indexOf(card.listId) + 1];
  const last = db.cards.filter((c) => c.listId === listId).sort(byPosition).at(-1);
  handle({ method: 'PATCH', path: `/cards/${card.id}/move`, userId, simulated: true, body: { listId, position: (last?.position ?? 0) + 1 } });
}

export function conflict(openCardId) {
  const card = readDb().cards.find((c) => c.id === (openCardId ?? 'TND-131'));
  if (!card) return;
  const dueDate = addDaysISO(card.dueDate ?? '2026-12-03', 1);
  handle({ method: 'PATCH', path: `/cards/${card.id}`, userId: 'pa', simulated: true, body: { changes: { dueDate } } });
}

// A hidden tab must not double the traffic of the visible one.
export function startSimulator(isBusy) {
  const timer = setInterval(() => {
    const { auto, offline } = useMockControl.getState();
    if (auto && !offline && document.visibilityState === 'visible' && !isBusy()) teammateMove();
  }, 7000);
  return () => clearInterval(timer);
}
