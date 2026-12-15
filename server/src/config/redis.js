import { createClient as createRedisClient } from 'redis';
import { logger } from '../utils/logger.js';
import { count, gauge } from '../utils/metrics.js';

// The shared Redis connection (Redis Phase B, docs/redis-plan.md). One client per process, for the
// Socket.io adapter and the rate-limit store to use once they are built; nothing uses it yet.
//
// Optional: without REDIS_URL the server runs as one instance, as before. A REDIS_URL that is set
// but unusable stops the server at startup, like every other setting (src/config/env.js).
// A Redis outage never stops the server or fails readiness (the database is the only readiness
// dependency): the client keeps reconnecting in the background, with a growing delay.
//
// Never logged or returned: the URL, user name or password. Messages name the setting only, and
// connection errors are logged by their code (ECONNREFUSED, WRONGPASS and so on), never their
// text, which can quote the host.

const SCHEMES = ['redis:', 'rediss:'];
const HINT = 'Set REDIS_URL to redis://… or rediss://…, or leave it empty to run as one instance.';

export const REDIS_CONNECT_TIMEOUT_MS = 5_000; // one connection attempt
export const REDIS_STARTUP_WAIT_MS = 10_000; // how long startup waits before going on without Redis
export const REDIS_CLOSE_TIMEOUT_MS = 3_000; // a clean close, then the connection is cut
export const REDIS_COMMAND_TIMEOUT_MS = 1_000; // the longest a request waits for one command
// The most commands the shared client holds, sent or waiting to be: beyond it, a command fails at
// once ("The queue is full") instead of queueing. The copies the Socket.io adapter makes inherit it;
// they hold one or two commands each.
export const REDIS_COMMAND_QUEUE_MAX = 1_000;
const RETRY_BASE_MS = 250;
const RETRY_MAX_MS = 10_000;
const RETRY_JITTER_MS = 250;

/** Statuses, as redisStatus() and the health routes report them. */
export const REDIS_STATUSES = ['not-configured', 'connecting', 'connected', 'reconnecting', 'disconnected'];

/**
 * REDIS_URL checked: null when unset or empty (Redis is off), the URL otherwise. Throws an Error
 * naming the setting, never its value.
 */
export function readRedisUrl(value = process.env.REDIS_URL) {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  if (!URL.canParse(trimmed)) throw new Error(`REDIS_URL is not a valid URL. ${HINT}`);
  const url = new URL(trimmed);
  if (!SCHEMES.includes(url.protocol) || !url.hostname) {
    throw new Error(`REDIS_URL must start with redis:// or rediss:// and name a host. ${HINT}`);
  }
  return trimmed;
}

/** Milliseconds before reconnect attempt `retries` (0 first): 250 ms doubling to at most 10 s, plus up to 250 ms. */
export function reconnectDelay(retries, random = Math.random) {
  return Math.min(RETRY_BASE_MS * 2 ** Math.min(retries, 16), RETRY_MAX_MS) + Math.floor(random() * RETRY_JITTER_MS);
}

// What went wrong with the connection, as something safe to log: never the message (it can quote
// the host or a credential), only a system code (ECONNREFUSED, ENOTFOUND, ETIMEDOUT and so on) or
// the client's own error class. node-redis's classes leave `name` as plain "Error", and a socket
// the server closed (a shutdown, a restart, a dropped connection) has no code at all, so the class
// is read from the constructor, and the common ones are said in words.
const CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,39}$/;
const CLASS_PATTERN = /^[A-Za-z]{1,60}Error$/;
const codeOf = (error) => (typeof error?.code === 'string' && CODE_PATTERN.test(error.code) ? error.code : null);
const typeOf = (error) => {
  for (const candidate of [error?.constructor?.name, error?.name]) {
    if (typeof candidate === 'string' && candidate !== 'Error' && CLASS_PATTERN.test(candidate)) return candidate;
  }
  return null;
};
const IN_WORDS = {
  SocketClosedUnexpectedlyError: 'socket closed',
  ConnectionTimeoutError: 'connection attempt timed out',
  SocketTimeoutError: 'no answer in time',
};
const describe = (error) => {
  const code = codeOf(error);
  const type = typeOf(error);
  return { name: type ?? 'Error', ...(code && { code }) };
};
const reason = (error) => {
  const code = codeOf(error);
  if (code) return code;
  const type = typeOf(error);
  return type ? (IN_WORDS[type] ?? type) : 'unknown cause';
};
// The first log line of an outage: a connection that was lost, or one that could not be made.
const lostOrFailed = (error) => (typeOf(error) === 'SocketClosedUnexpectedlyError'
  ? 'Redis connection lost (socket closed); retrying in the background'
  : `Redis connection error (${reason(error)}); retrying in the background`);
// The last connection error, as something safe to show anyone who may see the status (the
// Monitoring page): a code such as ENOTFOUND, ECONNREFUSED or ETIMEDOUT, or an error class name
// such as ConnectionTimeoutError. Never a message, which could quote the host or a credential.
const safeCode = (error) => {
  const code = typeof error?.code === 'string' ? error.code : null;
  if (code && /^[A-Z][A-Z0-9_]{1,39}$/.test(code)) return code;
  const name = typeof error?.name === 'string' ? error.name : null;
  return name && /^[A-Za-z]{1,60}Error$/.test(name) && name !== 'Error' ? name : null;
};
// The first word of a Redis error reply (NOAUTH, WRONGPASS, NOPERM, OOM…): a fixed protocol code,
// never a host or a credential. Anything that is not one all-capital word gives null.
const replyCode = (error) => {
  const word = typeof error?.message === 'string' ? error.message.split(' ', 1)[0] : '';
  return CODE_PATTERN.test(word) ? word : null;
};

let client = null;
let status = 'not-configured';
let connecting = null; // the startup attempt in progress, shared by concurrent callers
let closing = null;
let everConnected = false;
let errorLogged = false; // one log line per outage, not one per attempt
let lastErrorCode = null; // safeCode of the latest connection error; cleared once connected
// A REDIS_URL without a password (see verify): each new connection is checked with a PING.
let checkEachConnection = false;
let checkTimer = null; // the next PING after one that failed
let checkRun = 0; // the check in progress; a newer one (or a close) makes older ones do nothing
let settleFirstCheck = null; // tells startup how the first check went
let jitter = Math.random;

// Told of every status change, for integrations that follow the connection (the Socket.io adapter).
const statusListeners = new Set();

function setStatus(next) {
  const previous = status;
  status = next;
  gauge('redis.connected', next === 'connected' ? 1 : 0);
  if (next === previous) return;
  for (const listener of statusListeners) {
    try {
      listener(next, previous);
    } catch (error) {
      logger.error('redis.listener_failed', `A Redis status listener failed: ${error.message}`, { error });
    }
  }
}

/**
 * Calls `listener(status, previous)` on each change of redisStatus(). Returns a function that
 * removes it. Adding the same function twice registers it once.
 */
export function onRedisStatus(listener) {
  statusListeners.add(listener);
  return () => { statusListeners.delete(listener); };
}

function markConnected() {
  const again = everConnected;
  everConnected = true;
  errorLogged = false;
  lastErrorCode = null;
  setStatus('connected');
  logger.info(again ? 'redis.reconnected' : 'redis.connected', again ? 'Redis reconnected' : 'Redis connected');
}

// A REDIS_URL without a password: node-redis sends no AUTH, and when the server requires one it
// still reports the connection "ready" (it ignores the NOAUTH answer to its CLIENT SETINFO), while
// every command then fails. So such a connection counts only once a PING is answered. Until then
// Redis is unavailable (status "reconnecting", error NOAUTH or whatever failed), as during an
// outage, and the PING is repeated on the same connection with the reconnect delays (250 ms
// doubling to 10 s): never a reconnect loop. It recovers by itself once a PING is answered (the
// server stops requiring a password). With a password, the handshake's AUTH proves it already: a
// wrong one fails the connection itself. Errors of later commands (OOM and the like) never start
// a check.
function verify(redis, attempt) {
  clearTimeout(checkTimer);
  checkRun += 1;
  const run = checkRun;
  const current = () => run === checkRun && client === redis && !closing && redis.isReady;
  const pong = Promise.resolve().then(() => redis.sendCommand(['PING'], { timeout: REDIS_COMMAND_TIMEOUT_MS }));
  pong.catch(() => {});
  raceTimeout(pong, REDIS_COMMAND_TIMEOUT_MS).then(() => {
    if (!current()) return;
    markConnected();
    settleFirstCheck?.(true);
  }, (error) => {
    if (!current()) return;
    count('redis.errors');
    lastErrorCode = replyCode(error) ?? safeCode(error) ?? lastErrorCode;
    setStatus('reconnecting');
    if (!errorLogged) {
      errorLogged = true;
      logger.warn('redis.error', `Redis refuses commands on its connection (${lastErrorCode ?? 'unknown cause'}); retrying in the background`, { error: { name: typeOf(error) ?? 'Error', ...(lastErrorCode && { code: lastErrorCode }) } });
    }
    settleFirstCheck?.(false);
    checkTimer = setTimeout(() => { if (current()) verify(redis, attempt + 1); }, reconnectDelay(attempt, jitter));
    checkTimer.unref?.();
  });
}

// Each client's handlers stay attached for good, and do nothing once it is no longer the shared
// client (closed): a closed client can then never change the status, and its 'error' handler is
// always there, so a late error cannot crash the process. (Removing them is not reliable:
// node-redis's client is Object.create() of an inner object that emits the events, and both
// removeAllListeners() and the removal of an event's last listener give the outer object a table
// of its own, leaving the inner one's handlers in place.)
function listen(redis) {
  const on = {};
  // Without an 'error' listener, an error event would crash the process.
  on.error = (error) => {
    count('redis.errors');
    lastErrorCode = safeCode(error) ?? lastErrorCode;
    if (status === 'connected') setStatus('reconnecting');
    if (!errorLogged) {
      errorLogged = true;
      logger.warn('redis.error', lostOrFailed(error), { error: describe(error) });
    }
  };
  on.reconnecting = () => {
    count('redis.reconnects');
    if (status !== 'connecting') setStatus('reconnecting');
  };
  on.ready = () => {
    if (checkEachConnection) verify(redis, 0);
    else markConnected();
  };
  on.end = () => {
    // Only after a close we asked for, or when the client gave up.
    if (status !== 'not-configured') setStatus('disconnected');
  };
  for (const [event, handler] of Object.entries(on)) {
    redis.on(event, (...args) => { if (client === redis) handler(...args); });
  }
}

// ---------- commands, and a connection that stops answering ----------
//
// node-redis 5.10.0 (commands-queue.js) holds every command in a queue until Redis answers it. Its
// own per-command `timeout` removes a command only while it is still waiting to be written; once
// written, the command stays until a reply comes or the socket closes, and on a connection that has
// silently died (half-open) no reply ever comes and the socket does not close for many minutes.
// Every write also resets Node's idle timer, so neither `socketTimeout` nor node-redis's own PING
// (`pingInterval`, which waits forever for its reply) notices while requests keep coming.
// So, for every command sent through sendRedisCommand:
// 1. node-redis's `timeout` removes it from the queue if it was not written within the time;
// 2. the caller stops waiting after the same time either way, and its late outcome is handled
//    here, so it can never become an unhandled rejection;
// 3. a command that timed out starts a check: one PING, given the same time. If that fails too,
//    the connection is presumed dead and is restarted: destroy() rejects everything still queued
//    (sent or not), and connect() opens a new connection on the same client object, so everything
//    holding it (rate limits, quotas, the Socket.io adapter) carries on with it;
// 4. REDIS_COMMAND_QUEUE_MAX caps the queue meanwhile, so it can never grow without bound.
// A Redis that is merely slow answers the PING and is left alone.

class RedisCommandError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RedisCommandError';
  }
}
const timedOut = (error) => error?.name === 'TimeoutError' || error?.name === 'RedisCommandTimeoutError';
const queueFull = (error) => error?.message === 'The queue is full';

// The client whose connection is being checked (one PING at a time per client). A check still
// running for a client that has since been closed never holds up the checks of its successor.
const probing = new WeakSet();

function raceTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new RedisCommandError(`Redis did not answer within ${ms} ms`), { name: 'RedisCommandTimeoutError' })), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

// Destroys and reconnects the shared client after it stopped answering. Not while closing.
function restartConnection(redis) {
  if (client !== redis || closing) return;
  count('redis.stall_restarts');
  logger.warn('redis.stalled', 'Redis stopped answering; dropping the connection and reconnecting.');
  try {
    redis.destroy(); // rejects every queued command; emits 'end' (status: disconnected)
  } catch { /* already closed */ }
  if (client !== redis || closing) return;
  Promise.resolve().then(() => redis.connect()).catch(() => { /* reported through the 'error' events */ });
}

// After a timeout: is the connection still answering at all?
function checkConnection(redis) {
  if (probing.has(redis) || closing || client !== redis || !redis.isReady) return;
  probing.add(redis);
  (async () => {
    const pong = Promise.resolve().then(() => redis.sendCommand(['PING'], { timeout: REDIS_COMMAND_TIMEOUT_MS }));
    pong.catch(() => {});
    const answered = await raceTimeout(pong, REDIS_COMMAND_TIMEOUT_MS).then(() => true, () => false);
    if (!answered) restartConnection(redis);
  })().finally(() => { probing.delete(redis); });
}

/**
 * Sends one raw command (`args`: the command and its arguments, as strings) on the shared client,
 * for the rate limits and quotas. Rejects at once when Redis is not connected, and within
 * `timeoutMs` (one second) whatever happens; never leaves a command queued past that time unless
 * it was already written, and restarts a connection that stopped answering (see above).
 */
export async function sendRedisCommand(args, { timeoutMs = REDIS_COMMAND_TIMEOUT_MS } = {}) {
  const redis = client;
  if (!redis || !isRedisReady()) throw new RedisCommandError('Redis is not connected');
  const sent = Promise.resolve().then(() => redis.sendCommand(args, { timeout: timeoutMs }));
  sent.catch(() => {}); // its outcome after we stopped waiting is not needed
  try {
    return await raceTimeout(sent, timeoutMs);
  } catch (error) {
    if (timedOut(error)) {
      count('redis.command_timeouts');
      checkConnection(redis);
    } else if (queueFull(error)) {
      count('redis.queue_full');
      checkConnection(redis);
    }
    throw error;
  }
}

function wait(promise, ms) {
  let timer;
  return Promise.race([
    promise.then(() => 'done', (error) => ({ error })),
    new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), ms); timer.unref?.(); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Connects the shared client, once. Without REDIS_URL it does nothing and resolves with null.
 * Otherwise it waits up to `startupWaitMs` for the first connection, then resolves either way:
 * with the client when connected, or with null while the client keeps retrying in the background.
 * Never rejects for a connection problem; throws only for an unusable REDIS_URL.
 * Calling it again returns the same attempt or client; it never opens a second connection.
 *
 * `createClient` and `random` are for tests.
 */
export function connectRedis({ url = process.env.REDIS_URL, createClient = createRedisClient, startupWaitMs = REDIS_STARTUP_WAIT_MS, random = Math.random } = {}) {
  if (connecting) return connecting;
  if (client) return Promise.resolve(isRedisReady() ? client : null);
  const checked = readRedisUrl(url);
  lastErrorCode = null;
  // No password in the URL: no AUTH in the handshake, so each connection is checked (verify).
  checkEachConnection = Boolean(checked) && !new URL(checked).password;
  jitter = random;
  const firstCheck = checkEachConnection ? new Promise((resolve) => { settleFirstCheck = resolve; }) : null;
  if (!checked) {
    setStatus('not-configured');
    logger.info('redis.off', 'Redis: off (no REDIS_URL); running as one instance.');
    return Promise.resolve(null);
  }

  const redis = createClient({
    url: checked,
    commandsQueueMaxLength: REDIS_COMMAND_QUEUE_MAX,
    socket: {
      connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
      reconnectStrategy: (retries) => reconnectDelay(retries, random),
    },
  });
  client = redis;
  everConnected = false;
  errorLogged = false;
  setStatus('connecting');
  listen(redis);

  const attempt = redis.connect();
  // Settles later if startup stops waiting; its failure is already reported by the 'error' events.
  attempt.catch(() => {});
  const startup = (async () => {
    const startedAt = Date.now();
    const outcome = await wait(attempt, startupWaitMs);
    if (client !== redis) return null; // closed while connecting
    if (outcome === 'done' && redis.isReady) {
      if (!firstCheck) return redis;
      // Connected without a password: usable only once its PING is answered (verify).
      await wait(firstCheck, Math.max(startupWaitMs - (Date.now() - startedAt), REDIS_COMMAND_TIMEOUT_MS));
      if (client !== redis) return null;
      if (status === 'connected') return redis;
    }
    if (outcome.error) {
      // The client gave up (its strategy never does, but a closed client can): nothing to retry.
      setStatus('disconnected');
      logger.warn('redis.unavailable', `Redis could not connect (${reason(outcome.error)}); running as one instance.`, { error: describe(outcome.error) });
      return null;
    }
    setStatus(status === 'connected' ? 'connected' : 'reconnecting');
    logger.warn('redis.unavailable', `Redis did not connect within ${startupWaitMs} ms${lastErrorCode ? ` (last error: ${lastErrorCode})` : ''}; starting without it and retrying in the background.`, lastErrorCode ? { error: { code: lastErrorCode } } : undefined);
    return null;
  })().finally(() => {
    // Only this attempt's own lock: a newer attempt, after a shutdown, keeps its lock.
    if (connecting === startup) connecting = null;
  });
  connecting = startup;
  return startup;
}

/**
 * Closes the shared client: cleanly when connected (pending commands finish, within
 * `timeoutMs`), at once otherwise. Safe to call when Redis was never configured, never
 * connected, or is already closed; never rejects.
 */
export function disconnectRedis({ timeoutMs = REDIS_CLOSE_TIMEOUT_MS } = {}) {
  if (closing) return closing;
  const redis = client;
  if (!redis) return Promise.resolve();
  closing = (async () => {
    try {
      if (redis.isReady) {
        const outcome = await wait(Promise.resolve().then(() => redis.close()), timeoutMs);
        if (outcome.error) throw outcome.error;
        if (outcome === 'timeout') {
          logger.warn('redis.close_timeout', `Redis did not close within ${timeoutMs} ms; the connection was cut`);
          // close() has already marked the client closed, so destroy() then throws, but only after
          // rejecting every queued command: nothing stays queued on a connection that stopped answering.
          try { redis.destroy(); } catch { /* already marked closed */ }
        }
      } else if (redis.isOpen) {
        redis.destroy(); // still trying to connect: stop retrying
      }
    } catch (error) {
      logger.warn('redis.close_failed', `Closing the Redis connection failed (${reason(error)})`, { error: describe(error) });
      try { if (redis.isOpen) redis.destroy(); } catch { /* already closed */ }
    } finally {
      // From here on, this client's handlers do nothing (see listen); its 'error' handler stays.
      client = null;
      connecting = null;
      clearTimeout(checkTimer);
      checkRun += 1; // a check still in flight does nothing
      settleFirstCheck = null;
      setStatus('disconnected');
    }
  })().finally(() => { closing = null; }); // after the assignment, even when nothing was awaited
  return closing;
}

/** The shared client, or null when Redis is off or closed. Check isRedisReady() before relying on it. */
export const redisClient = () => client;
/** One of REDIS_STATUSES, from the client's own events: never "connected" for a client that is not. */
export const redisStatus = () => status;
/**
 * The connection as it may be shown (GET /api/workspace/monitoring): whether a REDIS_URL is set,
 * the status above, and the latest connection error's code (null once connected). Never the URL,
 * host, user or password.
 */
export const redisState = () => ({
  configured: status !== 'not-configured',
  status,
  error: status === 'connected' || status === 'not-configured' ? null : lastErrorCode,
});
export const isRedisReady = () => Boolean(client?.isReady) && status === 'connected';
