import { SOCKET_URL } from '../../lib/config.js';
import { getAccessToken } from '../api/http.js';

// Same interface for both: on(event, fn), emit(event, payload, ack), connect(), disconnect(),
// connected, and active (false when it will not retry by itself).
let pending = null;

export function getSocket() {
  pending ??= create();
  return pending;
}

// Socket.io calls `auth` before every attempt, so a reconnect always sends the latest token.
export const createRealSocket = (io, url) =>
  io(url, { auth: (send) => send({ token: getAccessToken() }), withCredentials: true });

async function create() {
  if (__USE_MOCKS__) return (await import('../../mocks/broadcast.js')).createMockSocket(getAccessToken);
  const { io } = await import('socket.io-client');
  return createRealSocket(io, SOCKET_URL);
}

export async function closeSocket() {
  const closing = pending;
  pending = null;
  (await closing)?.disconnect();
}
