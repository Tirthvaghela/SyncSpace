import { QrLoginSession } from '../models/index.js';
import { hashToken } from '../utils/tokenHash.js';
import { realtimeServer } from './registry.js';

// The "/qr-login" namespace: a browser that is not signed in waits here for the answer to its QR
// sign-in attempt (src/services/auth/qrLogin.js), so it learns at once when the code was scanned,
// approved, denied or expired. Its own namespace, because the main one requires a sign-in.
//
// - Joining needs the attempt's browser secret (handshake `auth.secret`), the one only the asking
//   browser holds; a socket is in exactly one room, its attempt's, and the server ends it when
//   the attempt expires.
// - Listen-only: no event from the browser is handled. The sign-in itself is collected over HTTP
//   (POST /api/auth/qr/claim), which checks everything again; an event here only says "ask now".
// - Across instances: with Redis connected this namespace is on the Redis Streams adapter too
//   (redisAdapter.js), so an approval handled on one instance reaches a browser connected to
//   another. Without Redis, or during an outage, the browser still learns by asking every few
//   seconds (the client polls as well), so nothing depends on these events arriving.
export const QR_NAMESPACE = '/qr-login';
export const qrRoom = (id) => `qr:${id}`;
const WAITING = ['waiting', 'scanned', 'approved'];
const MAX_TIMER_MS = 2 ** 31 - 1;

export async function authenticateQrSocket(socket, next) {
  const secret = socket.handshake.auth?.secret;
  try {
    if (typeof secret !== 'string' || secret.length < 32 || secret.length > 128) throw new Error('no secret');
    const attempt = await QrLoginSession.findOne(
      { secretHash: hashToken(secret), status: { $in: WAITING }, expiresAt: { $gt: new Date() } },
      { _id: 1, expiresAt: 1 },
    ).lean();
    if (!attempt) throw new Error('unknown');
    socket.data.qr = { id: String(attempt._id), expiresAt: attempt.expiresAt.getTime() };
    next();
  } catch {
    // The same answer for every refusal: nothing to learn by guessing.
    next(new Error('This sign-in code has expired.'));
  }
}

export function attachQrLogin(io) {
  const nsp = io.of(QR_NAMESPACE);
  nsp.use(authenticateQrSocket);
  nsp.on('connection', (socket) => {
    const { id, expiresAt } = socket.data.qr;
    socket.join(qrRoom(id));
    const timer = setTimeout(() => socket.disconnect(true), Math.min(MAX_TIMER_MS, Math.max(0, expiresAt - Date.now())));
    socket.on('disconnect', () => clearTimeout(timer));
  });
  return nsp;
}

/** Tells the browser waiting on attempt `id` what changed: { status }. Never account data. */
export function publishQrStatus(id, status) {
  realtimeServer()?.of(QR_NAMESPACE).to(qrRoom(id)).emit('qr:status', { status });
}
