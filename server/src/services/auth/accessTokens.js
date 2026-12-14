import jwt from 'jsonwebtoken';
import { readAuthConfig } from '../../config/auth.js';

// The access token names the user and the sign-in (session family) it belongs to. Requests
// are refused once that sign-in is revoked, so log-out and password resets end it at once.
export function signAccessToken(user, family) {
  const { jwt: options } = readAuthConfig();
  return jwt.sign({ sid: family }, options.secret, {
    algorithm: options.algorithm,
    subject: String(user._id),
    issuer: options.issuer,
    audience: options.audience,
    expiresIn: options.expiresInSeconds,
  });
}

// Returns { userId, family, expiresAt } (expiresAt in milliseconds) or null for anything
// invalid, expired or forged.
export function readAccessToken(token) {
  const { jwt: options } = readAuthConfig();
  try {
    const payload = jwt.verify(token, options.secret, { algorithms: [options.algorithm], issuer: options.issuer, audience: options.audience });
    if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string') return null;
    return { userId: payload.sub, family: payload.sid, expiresAt: payload.exp * 1000 };
  } catch {
    return null;
  }
}
