import { User } from '../models/index.js';
import { readAccessToken } from '../services/auth/accessTokens.js';
import { isFamilyActive } from '../services/auth/sessions.js';
import { logger } from '../utils/logger.js';
import { count } from '../utils/metrics.js';

// The same checks as requireAuth (src/middleware/requireAuth.js), at the Socket.io handshake.
// The frontend sends its access token as `auth: { token }` and reads it again before every
// attempt (client/src/services/socket/socket.js).
const ENDED = 'Your session has ended. Log in again.';

const refused = (message, status) => Object.assign(new Error(message), { data: { status } });

// Resolves with { userId, family, expiresAt } for a usable session, or throws a refusal whose
// message the client may show. The identity comes from the token only, never from a payload.
export async function readSocketIdentity(token) {
  const claims = typeof token === 'string' && token ? readAccessToken(token) : null;
  if (!claims || !/^[a-f0-9]{24}$/.test(claims.userId)) throw refused(ENDED, 401);
  const [user, active] = await Promise.all([User.findById(claims.userId, { verified: 1 }), isFamilyActive(claims.family, claims.userId)]);
  if (!user || !active) throw refused(ENDED, 401);
  if (user.verified !== true) throw refused('Verify your email before continuing.', 403);
  return { userId: claims.userId, family: claims.family, expiresAt: claims.expiresAt };
}

/**
 * Socket.io handshake middleware. A refusal reaches the client as `connect_error`, after which
 * Socket.io does not retry by itself; the client then refreshes its token and connects again
 * (client/src/services/realtime/connection.js, recover).
 */
export async function authenticate(socket, next) {
  try {
    socket.data.identity = await readSocketIdentity(socket.handshake.auth?.token);
    next();
  } catch (error) {
    count('sockets.auth_failures');
    // A refused sign-in is expected (an expired or ended session) and logged at info, by reason
    // only; never the token. Anything else is a failure of the check itself.
    if (error.data) logger.info('socket.auth_refused', `Socket sign-in refused: ${error.message}`, { status: error.data.status, socketId: socket.id });
    else logger.error('socket.auth_error', `Socket authentication failed: ${error.message}`, { error });
    next(error.data ? error : refused('Could not check your session. Try again.', 500));
  }
}
