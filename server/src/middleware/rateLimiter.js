import { MemoryStore, rateLimit } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import { env } from '../config/env.js';
import { isRedisReady, redisStatus, sendRedisCommand } from '../config/redis.js';
import { HttpError } from '../utils/httpError.js';
import { logger } from '../utils/logger.js';
import { count } from '../utils/metrics.js';

// Rate limits, counted in Redis when it is connected (Redis Phase B, decision 5 of
// docs/redis-plan.md), so every API instance shares one count; in this process's memory otherwise.
//
// - Redis not configured (no REDIS_URL): in memory, exactly as before.
// - Redis connected: in Redis (rate-limit-redis 6.0.2, through the shared client), under
//   "syncspace:<NODE_ENV>:rl:<limiter>:", so each limit and environment has its own keys.
// - Redis configured but unavailable (connecting, reconnecting, or a command that fails or takes
//   longer than a second): limits that guard email sending are refused with 503, so no email
//   goes out unless its limit was enforced (failClosed); every other limit counts in this
//   process's memory meanwhile, as one instance would.
//
// Each request is counted in exactly one place, chosen when it arrives, so nothing is counted
// twice when Redis comes and goes; counts kept in memory during an outage are not carried into
// Redis. Nothing follows Redis's events: the shared client is looked up on every request, so a
// reconnect takes effect on the next one without a restart.

// Every limiter's store, so tests can start from zero (resetAll clears the in-memory counts).
export const rateLimitStores = [];

export const RETRY_AFTER_UNAVAILABLE_S = 30;
const UNAVAILABLE_MESSAGE = 'This is temporarily unavailable. Please try again in a minute.';
const LIMITED_MESSAGE = 'Too many requests. Please try again later.';

/** The answer when a limit that guards email sending cannot be checked: 503, with Retry-After. */
export class RateLimitUnavailableError extends HttpError {
  constructor() {
    super(503, UNAVAILABLE_MESSAGE);
    this.name = 'RateLimitUnavailableError';
  }
}

// rate-limit-redis's documented node-redis form, `(...args) => client.sendCommand(args)`, through
// the shared client's command wrapper (src/config/redis.js, sendRedisCommand): it fails at once when
// Redis is not connected, within a second whatever happens, removes a command that could not be
// written in time from the client's queue, and restarts a connection that stopped answering. Also
// used by the quotas (src/services/rateQuotas.js).
export const sendCommand = (...args) => sendRedisCommand(args);

// One warning per outage, for all limiters together, and one notice when Redis counts again.
let outageLogged = false;
export function noteOutage(name, failClosed, error) {
  count(failClosed ? 'rate_limit.refused_unavailable' : 'rate_limit.memory_fallback');
  if (outageLogged) return;
  outageLogged = true;
  logger.warn('rate_limit.redis_unavailable', `Rate limits: Redis unavailable (${error?.name ?? 'not connected'}); email-sending limits refuse with 503, the others count on this instance only.`, { limiter: name });
}
export function noteRedisWorking() {
  if (!outageLogged) return;
  outageLogged = false;
  logger.info('rate_limit.redis_resumed', 'Rate limits: counting in Redis again.');
}

/**
 * A store for express-rate-limit that counts in Redis or in memory, request by request (see the
 * top of this file). `prefix` is unique per limiter, which express-rate-limit also checks.
 */
export class SharedRateLimitStore {
  constructor({ name, failClosed = false, redis = {} }) {
    this.name = name;
    this.failClosed = failClosed;
    this.prefix = `syncspace:${env.nodeEnv}:rl:${name}:`;
    this.localKeys = false;
    this.memory = new MemoryStore();
    // `redis` is for tests: { ready, status, store }.
    this.ready = redis.ready ?? isRedisReady;
    this.status = redis.status ?? redisStatus;
    this.redis = redis.store ?? new RedisStore({ sendCommand, prefix: this.prefix });
  }

  init(options) {
    this.memory.init(options);
    // Loads its scripts if Redis is up; if not, rate-limit-redis loads them on first use.
    Promise.resolve().then(() => this.redis.init(options)).catch(() => {});
  }

  // 'memory', 'redis', or 'unavailable' for a request arriving now.
  mode() {
    if (this.status() === 'not-configured') return 'memory';
    if (this.ready()) return 'redis';
    return this.failClosed ? 'unavailable' : 'memory';
  }

  async #use(operation, ...args) {
    const mode = this.mode();
    if (mode === 'memory') return this.memory[operation](...args);
    if (mode === 'redis') {
      try {
        const result = await this.redis[operation](...args);
        noteRedisWorking();
        return result;
      } catch (error) {
        noteOutage(this.name, this.failClosed, error);
        if (this.failClosed) throw new RateLimitUnavailableError();
        return this.memory[operation](...args);
      }
    }
    noteOutage(this.name, this.failClosed, null);
    throw new RateLimitUnavailableError();
  }

  increment(key) { return this.#use('increment', key); }

  get(key) { return this.#use('get', key); }

  async decrement(key) {
    try { await this.#use('decrement', key); } catch { /* a count left one too high expires with its window */ }
  }

  async resetKey(key) {
    try { await this.#use('resetKey', key); } catch { /* as above */ }
  }

  // Tests: in-memory counts only (Redis keys expire with their window).
  resetAll() { return this.memory.resetAll(); }

  shutdown() { this.memory.shutdown(); }
}

/**
 * A rate limiter: `limit` requests per `windowMs`, counted per client address, or by
 * `keyGenerator` (such as the signed-in person; such a limiter must come after requireAuth).
 * `name` keeps its counts apart from every other limiter's. `failClosed`: it guards email
 * sending, so it refuses with 503 rather than count without Redis when Redis is configured.
 * `skip(req)`: requests it does not count. `headers: false`: it sends no RateLimit headers, for a
 * second limiter on a route whose first limiter's headers must stay as they are.
 */
export function createRateLimiter({ name, limit, windowMs, keyGenerator, failClosed = false, redis, skip, headers = true }) {
  if (!name) throw new Error('createRateLimiter needs a name, to keep its counts apart.');
  const store = new SharedRateLimitStore({ name, failClosed, redis });
  rateLimitStores.push(store);
  const limiter = rateLimit({
    windowMs,
    limit,
    store,
    ...(keyGenerator && { keyGenerator }),
    ...(skip && { skip }),
    standardHeaders: headers ? 'draft-8' : false,
    legacyHeaders: false,
    message: { success: false, message: LIMITED_MESSAGE },
  });
  // A refusal for an unavailable limit says when to try again, then goes to the error handler,
  // which answers { success: false, message } with the 503.
  const middleware = (req, res, next) => limiter(req, res, (error) => {
    if (error instanceof RateLimitUnavailableError && !res.headersSent) res.set('Retry-After', String(RETRY_AFTER_UNAVAILABLE_S));
    next(error);
  });
  middleware.store = store;
  return middleware;
}

export const apiRateLimiter = createRateLimiter({ name: 'api', limit: 300, windowMs: 15 * 60 * 1000 });
