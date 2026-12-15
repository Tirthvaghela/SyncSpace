import { randomUUID } from 'node:crypto';
import { logger, withLogContext } from '../utils/logger.js';
import { recordRequest } from '../utils/metrics.js';

// Request IDs and the request log (Phase 21, agreed with Manish; replaces morgan).
//
// Every request gets an ID: the one Nginx (or another proxy) sent in X-Request-Id when it is
// 8 to 64 characters of letters, digits, ".", "_" and "-", otherwise a new UUID. It is sent back
// in X-Request-Id on every response, errors included, and is on every log record made while the
// request is handled, so a reported problem can be matched with its logs.
//
// One "http.request" record per request, when it ends: method, route template, status,
// duration, the signed-in user's id. Never the query string, body or headers; a path is logged
// only when no route matched, with invitation tokens replaced.

export const REQUEST_ID_HEADER = 'X-Request-Id';
const VALID_ID = /^[A-Za-z0-9._-]{8,64}$/;
const QUIET = /^\/api\/health(\/ready)?$/; // uptime checks: debug only

/** The request ID to use for an incoming `value`. */
export const requestIdFrom = (value) => (typeof value === 'string' && VALID_ID.test(value) ? value : randomUUID());

const template = (baseUrl, path) => `${baseUrl}${path === '/' && baseUrl ? '' : path}`;
// "/api/notes/:id" for the route that handled it, or null. Taken when the route matched: once a
// route's error leaves its router, Express has already put req.baseUrl back.
export const routeOf = (req) => req.routeTemplate ?? (req.route?.path !== undefined ? template(req.baseUrl, req.route.path) : null);

// Express sets req.route when a route matches, with req.baseUrl still that router's mount path.
function rememberRoute(req) {
  let route;
  Object.defineProperty(req, 'route', {
    configurable: true,
    enumerable: true,
    get: () => route,
    set: (value) => {
      route = value;
      if (typeof value?.path === 'string') req.routeTemplate = template(req.baseUrl, value.path);
    },
  });
}
const safePath = (req) => (req.originalUrl ?? req.url).split('?')[0].replace(/(\/invites?\/)[^/]+/g, '$1<token>').slice(0, 200);

export function requestContext(req, res, next) {
  const requestId = requestIdFrom(req.get(REQUEST_ID_HEADER));
  req.id = requestId;
  rememberRoute(req);
  res.set(REQUEST_ID_HEADER, requestId);
  const started = process.hrtime.bigint();
  let logged = false;
  const done = (aborted) => {
    if (logged) return;
    logged = true;
    try {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      const route = routeOf(req);
      const status = aborted ? 499 : res.statusCode;
      recordRequest(route ?? 'unmatched', status, ms);
      const fields = {
        requestId, method: req.method, route, ...(route ? {} : { path: safePath(req) }), status, durationMs: Math.round(ms * 10) / 10,
        ...(req.user?._id && { userId: String(req.user._id) }),
      };
      const quiet = QUIET.test(safePath(req)) && status < 400;
      const message = `${req.method} ${route ?? fields.path} ${aborted ? 'aborted by the client' : status} ${fields.durationMs}ms`;
      logger[quiet ? 'debug' : 'info'](aborted ? 'http.aborted' : 'http.request', message, fields);
    } catch { /* the request log must never break a request */ }
  };
  res.on('finish', () => done(false));
  res.on('close', () => done(!res.writableFinished));
  withLogContext({ requestId }, next);
}
