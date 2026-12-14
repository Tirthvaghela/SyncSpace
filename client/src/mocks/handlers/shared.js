import { roleCan } from '../../lib/permissions.js';
import { uuid } from '../../lib/ids.js';
import { useMockControl } from '../control.js';

export class HttpError extends Error {
  constructor(status, message, data) {
    super(message);
    Object.assign(this, { status, data });
  }
}
export const fail = (status, message, data) => { throw new HttpError(status, message, data); };

export const publicUser = ({ id, name, firstName, initials, color, email, area }) => ({ id, name, firstName, initials, color, email, area });
export const membershipOf = (db, userId) => db.memberships.find((m) => m.userId === userId);
export const clean = (value) => String(value ?? '').trim();

export function roleOf({ db, user, simulated }) {
  const membership = membershipOf(db, user.id);
  if (!membership) return null;
  return (!simulated && useMockControl.getState().role) || membership.role;
}

export function authorize(ctx, action, resource) {
  if (!roleCan(roleOf(ctx), action, resource)) fail(403, "You don't have permission to do that.");
}

// Whether a Viewer `userId` may open `board`: its old all-viewers flag (the seeded demo board),
// or the board shared with them in particular (`viewerIds`, PUT /boards/:id/viewers/:userId).
export const sharedWith = (board, userId) => Boolean(board.sharedWithGuests) || (board.viewerIds ?? []).includes(userId);

// A board as the server sends it: `sharedWithGuests` says, for a Viewer, whether it is shared with
// them, and for everyone else, whether it is shared with any Viewer. `viewerIds` stays private.
export function boardView(ctx, board) {
  const { viewerIds = [], ...rest } = board;
  const shared = roleOf(ctx) === 'viewer' ? sharedWith(board, ctx.user.id) : Boolean(board.sharedWithGuests) || viewerIds.length > 0;
  return { ...rest, sharedWithGuests: shared };
}

export function findBoard(ctx, id, action = 'board:view') {
  const membership = membershipOf(ctx.db, ctx.user.id);
  const board = ctx.db.boards.find((b) => b.id === id && b.workspaceId === membership?.workspaceId);
  if (!board) fail(404, 'This board does not exist or was removed.');
  authorize(ctx, 'board:view', { sharedWithGuests: sharedWith(board, ctx.user.id) });
  if (action !== 'board:view') authorize(ctx, action);
  return board;
}
export function findCard(ctx, id, action) {
  const card = ctx.db.cards.find((c) => c.id === id);
  if (!card) fail(404, 'This card does not exist or was removed.');
  return { card, board: findBoard(ctx, card.boardId, action) };
}
export const cardView = (db, card) => ({
  ...card,
  done: db.lists.find((l) => l.id === card.listId)?.stage === 'done',
  // As the server (boardService.js cardView): when it was completed, only while it is done.
  completedAt: (db.lists.find((l) => l.id === card.listId)?.stage === 'done' && card.completedAt) || null,
  commentCount: db.comments.filter((c) => c.cardId === card.id).length,
});
export const isMemberId = (db, board, id) => db.memberships.some((m) => m.userId === id && m.workspaceId === board.workspaceId);

// `override` is the dev panel's role, which only applies to this tab's own user.
export function canViewBoard(db, userId, boardId, { override } = {}) {
  const board = db.boards.find((b) => b.id === boardId);
  const membership = membershipOf(db, userId);
  return Boolean(board) && membership?.workspaceId === board.workspaceId && roleCan(override || membership.role, 'board:view', { sharedWithGuests: sharedWith(board, userId) });
}

// Every board mutation bumps the board version and tells the room.
export function publish(ctx, board, event, payload) {
  board.version += 1;
  ctx.boardId = board.id;
  ctx.emit(event, { boardId: board.id, version: board.version, actorId: ctx.user.id, clientMutationId: ctx.body?.clientMutationId, ...payload });
}
export function addLog(ctx, card, text) {
  ctx.db.activity.unshift({ id: uuid(), userId: ctx.user.id, boardId: card.boardId, cardId: card.id, text, createdAt: ctx.now });
  ctx.db.activity.splice(300);
}

export const defaultPreferences = () => ({
  mention: { inApp: true, email: true }, assignment: { inApp: true, email: true }, due: { inApp: true, email: false },
  comment: { inApp: true, email: false }, role: { inApp: true, email: true },
});
export function notify(ctx, userId, data) {
  const prefs = ctx.db.preferences[userId] ?? defaultPreferences();
  if (userId === ctx.user.id || !prefs[data.type].inApp) return;
  if (data.boardId && !canViewBoard(ctx.db, userId, data.boardId)) return;
  const item = { id: uuid(), userId, actorId: ctx.user.id, createdAt: ctx.now, read: false, quote: null, ...data };
  ctx.db.notifications.unshift(item);
  ctx.emit('notification:new', item);
}
