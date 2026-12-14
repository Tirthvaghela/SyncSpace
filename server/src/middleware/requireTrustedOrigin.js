import { env } from '../config/env.js';
import { HttpError } from '../utils/httpError.js';

// The refresh cookie is sent with cross-site requests in production (SameSite=None), so
// routes that use it refuse browser requests from any other site. Requests without an
// Origin header (not from a browser page) are allowed.
export function requireTrustedOrigin(req, res, next) {
  const origin = req.get('origin');
  if (origin && origin !== env.clientUrl) throw new HttpError(403, 'This request is not allowed from that site.');
  next();
}
