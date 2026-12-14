import { parseDuration } from '../utils/duration.js';

export const REFRESH_COOKIE = 'syncspace_refresh';
const MIN_SECRET_LENGTH = 32;

// Read on use rather than at import, so the app and its tests load without secrets.
// server.js calls it before starting, so a misconfigured server never accepts traffic.
export function readAuthConfig(env = process.env) {
  const secret = env.JWT_ACCESS_SECRET ?? '';
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`JWT_ACCESS_SECRET must be at least ${MIN_SECRET_LENGTH} characters. Generate one with: node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`);
  }
  const production = env.NODE_ENV === 'production';
  const accessTtl = env.ACCESS_TOKEN_EXPIRES_IN || '15m';
  const refreshTtl = env.REFRESH_TOKEN_EXPIRES_IN || '7d';
  const accessTtlMs = parseDuration(accessTtl, 'ACCESS_TOKEN_EXPIRES_IN');
  const refreshTtlMs = parseDuration(refreshTtl, 'REFRESH_TOKEN_EXPIRES_IN');
  if (accessTtlMs > refreshTtlMs) throw new Error('ACCESS_TOKEN_EXPIRES_IN must not be longer than REFRESH_TOKEN_EXPIRES_IN.');

  return {
    jwt: { secret, algorithm: 'HS256', issuer: 'syncspace-api', audience: 'syncspace-web', expiresInSeconds: accessTtlMs / 1000 },
    refreshTtlMs,
    // In production the app and the API are on different sites, so the cookie must be
    // SameSite=None and therefore Secure. Locally they share "localhost", so Strict works.
    cookie: {
      httpOnly: true,
      secure: production,
      sameSite: production ? 'none' : 'strict',
      path: '/api/auth', // sent only to the auth routes
      maxAge: refreshTtlMs,
    },
    // Verification links work for 24 hours; reset links for 60 minutes, as long as the hour each
    // account's reset emails are counted over (authService.js), so while that count holds a new
    // email back, the last one sent still works. The frontend's copy still says "30 minutes" until
    // it is updated (client/src/features/auth).
    verificationTtlMs: 24 * 60 * 60 * 1000,
    resetTtlMs: 60 * 60 * 1000,
    // Two tabs share the cookie and may refresh at the same moment.
    rotationGraceMs: 10_000,
    lockout: { maxFailures: 5, windowMs: 15 * 60 * 1000, lockMs: 15 * 60 * 1000 },
  };
}
