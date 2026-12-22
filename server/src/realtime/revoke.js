import { realtimeServer, sessionRoom, userRoom } from './registry.js';
import { logger } from '../utils/logger.js';
import { count } from '../utils/metrics.js';

// Ends the real-time connections of sign-ins that have just been revoked, so they stop at once
// rather than at their next token expiry. The client then tries to refresh its token, is
// refused, and signs out (client/src/services/realtime/connection.js, recover). Called by
// src/services/auth/sessions.js after the revocation is saved. Never throws.

function disconnect(room, fields) {
  try {
    const io = realtimeServer();
    if (!io) return;
    io.in(room).disconnectSockets(true);
    // Live notes have their own namespace (notes.js); its sockets join the same rooms.
    io.of('/notes').in(room).disconnectSockets(true);
    count('sockets.revoked_disconnects');
    logger.info('socket.revoked', 'Ended real-time connections of a revoked sign-in', fields);
  } catch (error) {
    logger.error('realtime.revoke_failed', `Could not end real-time connections: ${error.message}`);
  }
}

/** Every socket of one sign-in (logging out, or a reused refresh token). */
export const disconnectSession = (family) => disconnect(sessionRoom(family), { scope: 'session' });

/** Every socket of every sign-in of one person (a password reset ends them all). */
export const disconnectUser = (userId) => disconnect(userRoom(String(userId)), { scope: 'user', userId: String(userId) });
