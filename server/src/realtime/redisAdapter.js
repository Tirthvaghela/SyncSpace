import { createAdapter as createStreamsAdapter } from '@socket.io/redis-streams-adapter';
import { isRedisReady, onRedisStatus, redisClient } from '../config/redis.js';
import { logger } from '../utils/logger.js';
import { QR_NAMESPACE } from './qrLogin.js';

// The namespaces on the Redis adapter, all installed together.
export const REDIS_NAMESPACES = Object.freeze(['/', QR_NAMESPACE]);

// The Redis Streams adapter for Socket.io (Redis Phase B, docs/redis-plan.md), so that a board
// event published on one server instance reaches sockets connected to another. The main
// namespace ("/") uses it, and so does "/qr-login" (qrLogin.js), so that a QR sign-in approved on
// one instance reaches the browser waiting on another. Both share one adapter factory, so one
// stream and the same two connections. Live notes ("/notes") keep the in-memory adapter until
// their own cross-instance design is built (phase C, decision 4), so their behaviour does not change.
//
// - No Redis configured, or not connected yet: the in-memory adapter, exactly as before.
// - Redis connected (at startup or later): the Streams adapter is installed once. Sockets already
//   connected keep their rooms: memberships are copied into it, so nothing needs to reconnect.
// - Redis lost afterwards: the Streams adapter stays (it resumes its stream when Redis is back).
//   While Redis is down, every command it sends fails at once instead of waiting, so events still
//   reach the sockets on this instance, without delay; other instances miss them until Redis is
//   back. Cross-instance delivery resumes on its own, without a restart.
//
// The adapter itself opens two more connections, copies of the shared client
// (`duplicate()`, made inside @socket.io/redis-streams-adapter 0.3.1): one reads the stream
// (a blocking XREAD) and one subscribes to its PUB/SUB channels. Its API offers no way to avoid
// them. They inherit the shared client's settings: URL, connection timeout and retry delays.
//
// Logged: what changed, never a URL, host or credential, and errors by their class name only.

export const ADAPTER_OPTIONS = Object.freeze({
  streamName: 'syncspace:socket.io',
  channelPrefix: 'syncspace:socket.io',
});
// The longest a broadcast waits for Redis before it is delivered on this instance anyway.
export const REDIS_COMMAND_TIMEOUT_MS = 1_000;

// The commands the adapter sends on the shared client (dist/util.js of the package): XADD for
// broadcasts, PUBLISH for its short-lived messages, PUBSUB NUMSUB (sendCommand) to count servers,
// XRANGE, SET and MULTI only for connection-state recovery, which SyncSpace does not enable.
const GUARDED = new Set(['xAdd', 'publish', 'sPublish', 'sendCommand', 'xRange', 'set']);

class RedisUnavailableError extends Error {
  constructor(message = 'Redis is not connected') {
    super(message);
    this.name = 'RedisUnavailableError';
  }
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new RedisUnavailableError(`Redis did not answer within ${ms} ms`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * The shared client as the adapter sees it: its commands fail at once while Redis is not
 * connected, and after `timeoutMs` if it does not answer, rather than queueing until Redis is
 * back (which would hold up every event on this instance too). A failure is always handled here
 * as well, because the adapter sends PUBLISH without waiting for or checking the result.
 * Everything else (duplicate(), properties) is the client's own.
 */
export function guardClient(redis, { ready = isRedisReady, timeoutMs = REDIS_COMMAND_TIMEOUT_MS } = {}) {
  return new Proxy(redis, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (!GUARDED.has(property)) return value.bind(target);
      return (...args) => {
        const result = ready()
          ? withTimeout(Promise.resolve().then(() => value.apply(target, args)), timeoutMs)
          : Promise.reject(new RedisUnavailableError());
        result.catch(() => {});
        return result;
      };
    },
  });
}

/**
 * Puts Socket.io's main namespace and "/qr-login" (REDIS_NAMESPACES) on the Redis Streams adapter
 * whenever the shared Redis client is connected, now or later, once. Returns { mode(), close() }: mode() is 'redis' or 'memory';
 * close() stops following Redis and closes the adapter (its own connections end with it).
 *
 * `client`, `ready`, `onStatus` and `createAdapter` are for tests.
 */
export function useRedisAdapter(io, {
  client = redisClient,
  ready = isRedisReady,
  onStatus = onRedisStatus,
  createAdapter = createStreamsAdapter,
  timeoutMs = REDIS_COMMAND_TIMEOUT_MS,
} = {}) {
  let installed = null; // the Streams adapters, one per namespace in REDIS_NAMESPACES, once installed
  let closed = false;
  let outage = false;

  function install(when) {
    if (installed || closed) return;
    const redis = client();
    if (!redis || !ready()) return;
    const moves = [];
    try {
      const factory = createAdapter(guardClient(redis, { ready, timeoutMs }), ADAPTER_OPTIONS);
      for (const name of REDIS_NAMESPACES) {
        const nsp = io.of(name);
        const previous = nsp.adapter;
        const next = factory(nsp);
        // Counting other servers asks Redis (PUBSUB NUMSUB). Without Redis there are none to ask,
        // so fetchSockets() answers with this instance's sockets instead of failing.
        const countServers = next.serverCount.bind(next);
        next.serverCount = () => (ready() ? countServers().catch(() => 1) : Promise.resolve(1));
        // Rooms move over as they are: every socket keeps its user, session, board and workspace rooms.
        for (const [socketId, rooms] of previous.sids) next.addAll(socketId, new Set(rooms));
        moves.push({ nsp, previous, next });
      }
    } catch (error) {
      for (const { next } of moves) next.close?.();
      logger.error('realtime.redis_adapter_failed', `The Redis adapter could not be installed (${error?.name ?? 'Error'}); real-time stays on this instance only.`, { error: { name: error?.name } });
      return;
    }
    for (const { nsp, previous, next } of moves) {
      nsp.adapter = next;
      // Each socket keeps a reference to the adapter it joined rooms through.
      for (const socket of nsp.sockets.values()) socket.adapter = next;
      Promise.resolve(next.init?.()).catch(() => {});
      previous.close?.();
    }
    installed = moves.map(({ next }) => next);
    outage = false;
    const kept = moves[0].previous.sids.size;
    logger.info('realtime.redis_adapter', when === 'startup'
      ? 'Real-time: Redis adapter on (events reach every instance).'
      : `Real-time: Redis connected; Redis adapter on, ${kept} connected socket(s) kept their rooms.`);
  }

  const stopFollowing = onStatus((status) => {
    if (closed) return;
    if (status === 'connected') {
      if (!installed) {
        install('later');
      } else if (outage) {
        outage = false;
        logger.info('realtime.redis_adapter_resumed', 'Real-time: Redis is back; events reach other instances again.');
      }
    } else if (installed && !outage) {
      outage = true;
      logger.warn('realtime.redis_adapter_degraded', 'Real-time: Redis unavailable; events reach this instance only until it is back.');
    }
  });

  install('startup');
  if (!installed) {
    logger.info('realtime.memory_adapter', client() ? 'Real-time: Redis not connected yet; this instance only until it is.' : 'Real-time: one instance (no Redis).');
  }

  return {
    mode: () => (installed ? 'redis' : 'memory'),
    close: () => {
      if (closed) return;
      closed = true;
      stopFollowing();
      try {
        for (const adapter of installed ?? []) adapter.close();
      } catch (error) {
        logger.warn('realtime.redis_adapter_close_failed', `Closing the Redis adapter failed (${error?.name ?? 'Error'})`, { error: { name: error?.name } });
      }
    },
  };
}
