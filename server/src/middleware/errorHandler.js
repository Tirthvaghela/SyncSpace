import { reportError } from '../services/errorReporter.js';
import { logger } from '../utils/logger.js';
import { routeOf } from './requestContext.js';

// The last stop for every error a request raises, and the one place a request's unexpected
// error is reported (src/services/errorReporter.js), so it is logged once, with the request ID.
// Expected errors (HttpError: validation, sign-in, permission, not found, rate limits) are
// answers, not failures: the request log records their status and nothing is reported. A
// deliberate 503 (HttpError, such as a slow search) is logged as a warning.
//
// Express recognises error handlers by their four parameters, so keep `next`.
export function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    next(err);
    return;
  }

  const suppliedStatus = err?.status ?? err?.statusCode;
  const status = suppliedStatus >= 400 && suppliedStatus < 600 ? suppliedStatus : 500;

  // Deliberate errors (HttpError) carry a message written for people, even a 503.
  const deliberate = err?.expose === true;
  const unexpected = status >= 500 && !deliberate;
  const where = { method: req.method, route: routeOf(req), ...(req.user?._id && { userId: String(req.user._id) }) };
  if (unexpected) reportError(err, where);
  else if (status >= 500) logger.warn('http.unavailable', `${req.method} ${where.route ?? 'unmatched'}: ${err.message}`, { ...where, status });

  let message = err?.message || 'Request failed';
  if (unexpected) {
    // Internal details are logged but never sent to the client: only the request ID, so the
    // matching log can be found.
    message = 'Internal server error';
  } else if (err.type === 'entity.parse.failed') {
    message = 'Request body is not valid JSON';
  }

  // `data` is only sent with deliberate client errors, such as { retryAfter } on 429.
  const data = status < 500 ? err?.data : undefined;
  res.status(status).json({ success: false, message, ...(data !== undefined && { data }), ...(unexpected && req.id && { requestId: req.id }) });
}
