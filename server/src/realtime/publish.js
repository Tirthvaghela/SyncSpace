import { Board, Membership, User } from '../models/index.js';
import { publicNotifications } from '../services/notificationService.js';
import { boardRoom, realtimeServer, userRoom } from './registry.js';
import { logger } from '../utils/logger.js';
import { count } from '../utils/metrics.js';

// Board events after a successful HTTP change, in the shape of the frontend mock
// (client/src/mocks/handlers/shared.js, publish): every event carries
// { boardId, version, actorId, clientMutationId } plus its own fields. The sender receives its
// own events too; the frontend ignores their content by clientMutationId but counts the version.

// Without an attached Socket.io server (registry.js), publishing does nothing and the HTTP API
// works exactly as before.
export { useRealtime } from './registry.js';

/** One board event: `name`, and its payload with the fields every board event carries. */
export const boardEvent = ({ board, user, clientMutationId, name, version, ...fields }) => ({
  name,
  payload: { boardId: String(board._id), version, actorId: String(user._id), clientMutationId, ...fields },
});

// Of these users, the ones who may open the board now, by the same rules as boardAccess: the
// board's workspace is their active one, they are a member of it, and a Viewer only when the
// board is shared with them (the mock's mayReceive checks the same thing for every event).
// Presence uses it too (presence.js), to decide who may see that someone is on a board.
export async function mayViewNow(boardId, userIds) {
  const board = await Board.findById(boardId, { workspace: 1, viewers: 1 });
  if (!board) return new Set();
  const members = await activeMembers(board.workspace, userIds);
  const shared = new Set(board.viewers.map(String));
  return new Set([...members].filter(([id, role]) => role !== 'viewer' || shared.has(id)).map(([id]) => id));
}

/**
 * Of these users, the ones for whom this workspace is the active one and who are members of it
 * now, as Map(userId -> role): the workspace half of mayViewNow. Presence checks every recipient
 * with it (presence.js).
 */
export async function activeMembers(workspaceId, userIds) {
  const [users, memberships] = await Promise.all([
    User.find({ _id: { $in: userIds } }, { activeWorkspace: 1 }),
    Membership.find({ workspace: workspaceId, user: { $in: userIds } }, { user: 1, role: 1 }),
  ]);
  const inWorkspace = new Set(users.filter((u) => String(u.activeWorkspace) === String(workspaceId)).map((u) => String(u._id)));
  return new Map(memberships.filter((m) => inWorkspace.has(String(m.user))).map((m) => [String(m.user), m.role]));
}

async function deliver(io, boardId, events) {
  const room = boardRoom(boardId);
  const sockets = await io.in(room).fetchSockets();
  if (!sockets.length) return;
  const allowed = await mayViewNow(boardId, [...new Set(sockets.map((s) => s.data.identity.userId))]);
  for (const socket of sockets) {
    if (allowed.has(socket.data.identity.userId)) {
      // In order, to each socket: a move's renumbering always follows the move itself.
      for (const { name, payload } of events) socket.emit(name, payload);
    } else {
      socket.leave(room); // access ended since joining: no more events from this board
    }
  }
}

/**
 * Sends `events` (from boardEvent) to the board's room, in order. Call it only after the change
 * has committed, and only for the first successful execution of a request. It never throws, so a
 * failure here cannot fail the HTTP request; callers do not wait for it. Resolves when done.
 */
export function publishBoard(boardId, events) {
  const io = realtimeServer();
  if (!io || !events.length) return Promise.resolve();
  return deliver(io, String(boardId), events).catch((error) => {
    count('realtime.delivery_failures');
    logger.error('realtime.publish_failed', `Could not publish board events: ${error.message}`);
  });
}

/**
 * Sends each stored notification to its recipient as `notification:new`, in the shape of
 * GET /api/notifications, to their own user room only (every tab they have open, nobody else).
 * Who may receive one was decided when it was created (preferences, board access, never the
 * actor), exactly as the mock's notify() decides. Same rules as publishBoard: call it after the
 * change has committed, for the first successful execution only; it never throws.
 */
export function publishNotifications(notifications) {
  const io = realtimeServer();
  if (!io || !notifications.length) return Promise.resolve();
  return publicNotifications(notifications)
    .then((items) => { for (const item of items) io.to(userRoom(item.userId)).emit('notification:new', item); })
    .catch((error) => { count('realtime.delivery_failures'); logger.error('realtime.notifications_publish_failed', `Could not publish notifications: ${error.message}`); });
}
