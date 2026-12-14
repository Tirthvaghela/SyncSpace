import { User } from '../models/index.js';
import { readAccessToken } from '../services/auth/accessTokens.js';
import { endIfIdle, isFamilyActive } from '../services/auth/sessions.js';
import { HttpError } from '../utils/httpError.js';

// The frontend refreshes and retries on 401, so every failure here is the same 401.
const ENDED = 'Your session has ended. Log in again.';

export async function requireAuth(req, res, next) {
  const [scheme, token] = (req.get('authorization') ?? '').split(' ');
  const claims = scheme === 'Bearer' && token ? readAccessToken(token) : null;
  if (!claims || !/^[a-f0-9]{24}$/.test(claims.userId)) throw new HttpError(401, ENDED);
  const [user, active] = await Promise.all([User.findById(claims.userId), isFamilyActive(claims.family, claims.userId)]);
  if (!active) await endIfIdle(claims.family); // an idle sign-in ends now, with its real-time connections
  if (!user || !active) throw new HttpError(401, ENDED);
  // Identity comes from the verified token only, never from the request body.
  req.user = user;
  req.sessionFamily = claims.family;
  next();
}
