import { HttpError } from '../utils/httpError.js';

// Runs after requireAuth. Login already refuses unverified accounts; this also covers an
// account whose verification was withdrawn while a session was still open.
export function requireVerified(req, res, next) {
  if (req.user?.verified !== true) throw new HttpError(403, 'Verify your email before continuing.', { unverified: true });
  next();
}
