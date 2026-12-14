import { env } from '../config/env.js';
import { isRedisReady, redisStatus } from '../config/redis.js';
import { RateLimitUnavailableError, noteOutage, noteRedisWorking, sendCommand } from '../middleware/rateLimiter.js';
import { logger } from '../utils/logger.js';
import { count } from '../utils/metrics.js';

// Quotas: "at most `limit` units per `windowMs` for this key", where one call may take several
// units at once (an invitation request for 20 addresses takes 20). The window starts with the
// first unit taken and ends `windowMs` later, as express-rate-limit's windows do. Used for the
// invitation emails of a workspace and for notification emails (Redis Phase B, step 6).
//
// Where counted is decided per take, as for the rate limits (src/middleware/rateLimiter.js):
// - Redis not configured: in this process's memory.
// - Redis connected: in Redis, under "syncspace:<NODE_ENV>:quota:<name>:<key>", by one Lua script
//   that adds the units and takes them back if they would pass the limit, so concurrent takes on
//   any number of instances can never pass it together.
// - Redis configured but unavailable (or a command failing or slower than a second): `failClosed`
//   quotas refuse with RateLimitUnavailableError (503); the others count in memory meanwhile.
//
// Giving units back. A take that is allowed returns a reservation: which store took the units
// (Redis or memory), the key, how many, and which window they were counted in. give(reservation)
// returns them to that store and that window only, whatever Redis's state is by then:
// - a reservation taken in memory goes back to memory, even if Redis has reconnected since;
// - one taken in Redis goes back to Redis, even if Redis is down by then; if Redis cannot be
//   reached, nothing is given back (the units expire with their window) and the failure is logged
//   and counted. It is never given to memory instead;
// - if the window has ended (a new one may have started), nothing is given back, so units are
//   never taken off a later window that did not count them;
// - a reservation gives back at most the units it took, however many times give is called.
// Reservations are plain objects held only by the caller; they hold no secret and print as
// "[quota reservation]".

// KEYS[1]: the quota key, a hash { n: units used, w: the window's id }. ARGV: units, limit,
// window in ms. Returns { allowed (1/0), used, ms left in the window, window id }.
const TAKE = `
local used = redis.call('HINCRBY', KEYS[1], 'n', ARGV[1])
local window = redis.call('HGET', KEYS[1], 'w')
if not window then
  local now = redis.call('TIME')
  window = now[1] .. '-' .. now[2]
  redis.call('HSET', KEYS[1], 'w', window)
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
  ttl = tonumber(ARGV[3])
end
if used > tonumber(ARGV[2]) then
  redis.call('HINCRBY', KEYS[1], 'n', -tonumber(ARGV[1]))
  return { 0, used - tonumber(ARGV[1]), ttl, window }
end
return { 1, used, ttl, window }
`.trim();

// KEYS[1]: the quota key. ARGV: units, the window id from the take. Gives back at most what is
// used, only in that window. Returns the units used after, or -1 if that window has ended.
const GIVE = `
if redis.call('HGET', KEYS[1], 'w') ~= ARGV[2] then return -1 end
local used = tonumber(redis.call('HGET', KEYS[1], 'n') or '0')
local back = math.min(used, tonumber(ARGV[1]))
redis.call('HINCRBY', KEYS[1], 'n', -back)
return used - back
`.trim();

const MEMORY_SWEEP_AT = 10_000;

// Units each live reservation can still give back; a reservation not in here gives nothing.
const unreturned = new WeakMap();

function reservation(quota, store, key, units, window) {
  const held = Object.freeze({ quota, store, key, units, window, toJSON: () => '[quota reservation]', toString: () => '[quota reservation]' });
  unreturned.set(held, units);
  return held;
}

/**
 * A quota named `name` (unique; part of its Redis keys): `limit` units per `windowMs`.
 * Returns { take(key, units), give(reservation, units), reset() }:
 * - take resolves with { allowed, used, resetMs, reservation }; when allowed is false nothing is
 *   taken and there is no reservation.
 * - give(reservation, units = all of them) gives units back to where they were taken (see the top
 *   of this file). Resolves with the number of units given back; never throws.
 * `redis` is for tests: { ready, status, command }.
 */
export function createQuota({ name, limit, windowMs, failClosed = false, redis = {} }) {
  const prefix = `syncspace:${env.nodeEnv}:quota:${name}:`;
  const ready = redis.ready ?? isRedisReady;
  const status = redis.status ?? redisStatus;
  const command = redis.command ?? sendCommand;
  const memory = new Map(); // key -> { used, resetAt, window }
  let windows = 0;

  function memoryEntry(key, now) {
    let entry = memory.get(key);
    if (!entry || entry.resetAt <= now) {
      if (memory.size >= MEMORY_SWEEP_AT) for (const [k, e] of memory) if (e.resetAt <= now) memory.delete(k);
      windows += 1;
      entry = { used: 0, resetAt: now + windowMs, window: windows };
      memory.set(key, entry);
    }
    return entry;
  }

  // Synchronous, so atomic within this process.
  function takeInMemory(key, units) {
    const now = Date.now();
    const entry = memoryEntry(key, now);
    if (entry.used + units > limit) return { allowed: false, used: entry.used, resetMs: entry.resetAt - now, reservation: null };
    entry.used += units;
    return { allowed: true, used: entry.used, resetMs: entry.resetAt - now, reservation: reservation(name, 'memory', key, units, entry.window) };
  }

  function giveInMemory(held, units) {
    const entry = memory.get(held.key);
    if (!entry || entry.window !== held.window || entry.resetAt <= Date.now()) return 0;
    const back = Math.min(entry.used, units);
    entry.used -= back;
    return back;
  }

  async function giveInRedis(held, units) {
    try {
      const left = Number(await command('EVAL', GIVE, '1', `${prefix}${held.key}`, String(units), String(held.window)));
      return left < 0 ? 0 : units;
    } catch (error) {
      // Never given to memory instead: memory did not count these units.
      count('quota.give_failed');
      logger.warn('quota.give_failed', `Could not give ${units} unit(s) back to the ${name} quota in Redis (${error?.name ?? 'Error'}); they expire with their window.`, { quota: name, units });
      return 0;
    }
  }

  // 'memory', 'redis' or 'unavailable' for a take made now.
  const mode = () => {
    if (status() === 'not-configured') return 'memory';
    if (ready()) return 'redis';
    return failClosed ? 'unavailable' : 'memory';
  };

  return {
    name,
    limit,
    async take(key, units = 1) {
      if (!Number.isInteger(units) || units < 1) throw new Error('A quota takes a whole number of units, at least 1.');
      const where = mode();
      if (where === 'memory') return takeInMemory(key, units);
      if (where === 'redis') {
        try {
          const [allowed, used, ttl, window] = await command('EVAL', TAKE, '1', `${prefix}${key}`, String(units), String(limit), String(windowMs));
          noteRedisWorking();
          const ok = Number(allowed) === 1;
          return { allowed: ok, used: Number(used), resetMs: Number(ttl), reservation: ok ? reservation(name, 'redis', key, units, String(window)) : null };
        } catch (error) {
          noteOutage(name, failClosed, error);
          if (failClosed) throw new RateLimitUnavailableError();
          return takeInMemory(key, units);
        }
      }
      noteOutage(name, failClosed, null);
      throw new RateLimitUnavailableError();
    },
    async give(held, units) {
      const left = held ? unreturned.get(held) : undefined;
      if (!left || held.quota !== name) return 0;
      const back = Math.min(left, Number.isInteger(units) && units > 0 ? units : left);
      // Counted off before giving, so two gives at once cannot both give the same units back.
      if (left - back > 0) unreturned.set(held, left - back);
      else unreturned.delete(held);
      return held.store === 'memory' ? giveInMemory(held, back) : giveInRedis(held, back);
    },
    // Tests: forget the in-memory counts.
    reset() { memory.clear(); },
  };
}
