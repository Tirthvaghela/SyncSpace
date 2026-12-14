import { createRateLimiter } from './rateLimiter.js';

const MINUTE = 60 * 1000;

// Per IP, on top of the general API limit and the per-account login lock. failClosed: the limit
// guards email sending, so with Redis configured but unavailable it refuses with 503 rather than
// count on one instance (src/middleware/rateLimiter.js). Signup sends an email every time
// (verification, or "already registered"). Each email is also counted per account, in the auth
// service (accountEmailQuotas), and skipped silently over its quota: there is no limit per address,
// so a stranger's requests can never get the owner's own requests refused.
export const authLimits = {
  login: createRateLimiter({ name: 'auth-login', limit: 20, windowMs: 15 * MINUTE }),
  signup: createRateLimiter({ name: 'auth-signup', limit: 10, windowMs: 60 * MINUTE, failClosed: true }),
  email: createRateLimiter({ name: 'auth-email', limit: 5, windowMs: 15 * MINUTE, failClosed: true }), // anything that sends an email
  token: createRateLimiter({ name: 'auth-token', limit: 20, windowMs: 15 * MINUTE }), // verification and reset links
  session: createRateLimiter({ name: 'auth-session', limit: 60, windowMs: 15 * MINUTE }), // refresh and logout
  // QR sign-in (services/auth/qrLogin.js): new codes; the waiting browser asking for its answer
  // (every 2 seconds while its socket is down, up to 90 seconds a code); scanning and approving.
  qrCreate: createRateLimiter({ name: 'auth-qr-create', limit: 30, windowMs: 15 * MINUTE }),
  qrClaim: createRateLimiter({ name: 'auth-qr-claim', limit: 900, windowMs: 15 * MINUTE }),
  qrApprove: createRateLimiter({ name: 'auth-qr-approve', limit: 30, windowMs: 15 * MINUTE }),
};
