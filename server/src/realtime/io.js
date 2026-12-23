import { Server } from 'socket.io';
import { env } from '../config/env.js';
import { flushNotes } from '../services/noteDocs.js';
import { authenticate } from './auth.js';
import { startIdleSweep } from './idleSweep.js';
import { attachNotes, detachNotes } from './notes.js';
import { attachQrLogin, QR_NAMESPACE } from './qrLogin.js';
import { trackPresence } from './presence.js';
import { useRedisAdapter } from './redisAdapter.js';
import { useRealtime } from './registry.js';
import { joinBoard, leaveBoard, sessionRoom, userRoom } from './rooms.js';
import { logger } from '../utils/logger.js';
import { count, gauge } from '../utils/metrics.js';

// Socket.io on the app's own HTTP server, for real-time board updates (README, "Client
// requirements: Socket.io"). Rooms live in this process's memory. With Redis connected, the main
// namespace's broadcasts also go through Redis (redisAdapter.js); presence and live notes are still
// per instance, so the API still runs as one instance until phase C (docs/redis-plan.md).
// Board events are published by src/realtime/publish.js after successful HTTP changes.

// setTimeout cannot wait longer than this; a longer token is checked again at its next join.
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Attaches Socket.io to `httpServer`. Resolves the socket's identity at the handshake, puts it
 * in its own `user:<id>` room (for notifications later), disconnects it when its access token
 * expires, and handles `board:join` and `board:leave`. Sockets whose sign-in ends while they are
 * open (idle, revoked, expired) are found and disconnected by the idle sweep (idleSweep.js).
 * Returns { io, close, expiryTimers, adapter, idleSweep }. `idleSweepMs`: for tests.
 */
export function attachRealtime(httpServer, { clientUrl = env.clientUrl, redis, idleSweepMs } = {}) {
  const io = new Server(httpServer, {
    cors: { origin: clientUrl, credentials: true },
    serveClient: false,
  });
  // The Redis Streams adapter when Redis is connected, now or later; in memory otherwise.
  // `redis` is for tests (redisAdapter.js, useRedisAdapter).
  const adapter = useRedisAdapter(io, redis);
  // Pending "token expired" disconnects, one per connected socket.
  const expiryTimers = new Map();
  // Services publish through this server from now on.
  const release = useRealtime(io);

  io.use(authenticate);
  // Counted always; each connection and disconnection logged at debug only (no content, no token).
  let connected = 0;
  io.on('connection', (socket) => {
    const { userId, family, expiresAt } = socket.data.identity;
    connected += 1;
    count('sockets.connections');
    gauge('sockets.connected', connected);
    logger.debug('socket.connected', 'Socket connected', { userId, socketId: socket.id, transport: socket.conn?.transport?.name });
    socket.join(userRoom(userId));
    // So that ending this sign-in can end exactly its sockets (revoke.js). Rooms are left
    // automatically when a socket disconnects, so nothing else needs cleaning up.
    socket.join(sessionRoom(family));

    // The client refreshes its token and reconnects when the server ends the connection.
    const timer = setTimeout(() => socket.disconnect(true), Math.min(MAX_TIMER_MS, Math.max(0, expiresAt - Date.now())));
    expiryTimers.set(socket.id, timer);
    socket.on('disconnect', (reason) => {
      clearTimeout(expiryTimers.get(socket.id));
      expiryTimers.delete(socket.id);
      connected -= 1;
      count('sockets.disconnections');
      gauge('sockets.connected', connected);
      logger.debug('socket.disconnected', `Socket disconnected (${reason})`, { userId, socketId: socket.id, reason });
    });

    socket.on('board:join', (payload, ack) => { joinBoard(socket, payload, ack); });
    socket.on('board:leave', (payload) => leaveBoard(socket, payload));
    // Who is online in the workspace, and where (presence.js). Separate from board rooms.
    trackPresence(socket);
  });

  // Live notes: their own namespace, so board events and presence above are unchanged.
  attachNotes(io);
  // Browsers waiting for a QR sign-in to be approved (qrLogin.js): no sign-in, listen-only.
  attachQrLogin(io);
  // Both namespaces' sockets, checked against their sign-in in MongoDB (idleSweep.js).
  const idleSweep = startIdleSweep(io, idleSweepMs ? { intervalMs: idleSweepMs } : {});

  // Ends every connection (timers are cleared by their disconnect handlers), after every open
  // note's stored edits are folded into it. The HTTP server itself is closed by the lifecycle.
  const close = async () => {
    await idleSweep.stop();
    await flushNotes().catch((error) => logger.error('notes.flush_failed', `Could not save open notes: ${error.message}`));
    detachNotes();
    release();
    io.of('/notes').disconnectSockets(true);
    io.of(QR_NAMESPACE).disconnectSockets(true);
    io.disconnectSockets(true);
    io.engine.close();
    // Last, once every socket is gone; the shared Redis client itself is closed after this, by
    // the server's shutdown (src/server.js).
    adapter.close();
  };
  return { io, close, expiryTimers, adapter, idleSweep };
}
