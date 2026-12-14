import { User } from '../models/index.js';
import { isFamilyActive } from '../services/auth/sessions.js';
import { boardAccess } from '../services/boardService.js';
import { boardRoom } from './registry.js';
import { logger } from '../utils/logger.js';
import { count } from '../utils/metrics.js';

// Room names are built in registry.js, from ids the server has checked. Clients cannot join a
// room themselves in Socket.io, so knowing or guessing a name gives no access.
export { boardRoom, sessionRoom, userRoom } from './registry.js';

const BOARD_ID = /^[a-f0-9]{24}$/;

// The refusals the frontend's mock sends (client/src/mocks/broadcast.js, join). The client hides
// the board on either (client/src/services/realtime/connection.js, settleJoin).
const FORBIDDEN = { status: 403, message: "You don't have permission to open this board." };
const MISSING = { status: 404, message: 'This board does not exist or was removed.' };

/**
 * `board:join` with `{ boardId }`. Checks access afresh on every join, with the same rules as
 * GET /api/boards/:id (boardAccess): the person's active workspace, their membership, and for a
 * Viewer, that the board is shared with them. Acknowledges `{ version }` once in the room, or
 * `{ error: { status, message } }`. A board in another workspace, an unknown id and a malformed
 * one are all 404, so a refusal never reveals that a board exists elsewhere.
 */
export async function joinBoard(socket, payload, ack) {
  const reply = typeof ack === 'function' ? ack : () => {};
  const { userId, family } = socket.data.identity;
  const boardId = payload?.boardId;
  try {
    if (typeof boardId !== 'string' || !BOARD_ID.test(boardId)) return reply({ error: MISSING });
    // A sign-in that has ended since the connection opened may not join anything.
    const [user, active] = await Promise.all([User.findById(userId), isFamilyActive(family, userId)]);
    if (!user || !active) {
      logger.info('socket.session_ended', 'board:join from an ended sign-in; disconnected', { userId, socketId: socket.id });
      socket.disconnect(true);
      return undefined;
    }
    const { board } = await boardAccess(user, boardId);
    await socket.join(boardRoom(board._id));
    count('sockets.board_joins');
    logger.debug('socket.board_joined', 'Joined a board room', { userId, boardId, socketId: socket.id });
    return reply({ version: board.version });
  } catch (error) {
    if (error.status === 404 || error.status === 403) {
      count('sockets.board_join_denied');
      logger.info('socket.board_join_denied', `board:join refused (${error.status})`, { userId, boardId, status: error.status });
    }
    if (error.status === 404) return reply({ error: MISSING });
    if (error.status === 403) return reply({ error: FORBIDDEN }); // no workspace, removed, or not shared
    logger.error('socket.board_join_failed', `board:join failed: ${error.message}`);
    // Anything else is not a refusal: the client keeps the board and tries again later.
    return reply({ error: { status: 500, message: 'Could not join the board. Try again.' } });
  }
}

/** `board:leave` with `{ boardId }`: this socket leaves that board's room, if it was in it. */
export function leaveBoard(socket, payload) {
  const boardId = payload?.boardId;
  if (typeof boardId === 'string' && BOARD_ID.test(boardId)) socket.leave(boardRoom(boardId));
}
