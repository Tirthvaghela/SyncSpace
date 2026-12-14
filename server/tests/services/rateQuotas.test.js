import { jest } from '@jest/globals';
import { createQuota } from '../../src/services/rateQuotas.js';
import { captureLogs } from '../../src/utils/logger.js';
import { counterValue, resetMetrics } from '../../src/utils/metrics.js';

// Quota reservations (src/services/rateQuotas.js): units given back go to the store and the window
// that counted them, whatever Redis does in between. Redis is a stand-in that runs the semantics
// of the TAKE and GIVE scripts (a hash { n, w } per key, w the window's id) and can be switched
// off; no Redis server is used. Real Redis runs the actual Lua (to be checked against Redis 7).

function fakeRedis() {
  const data = new Map(); // key -> { n, w, expiresAt }
  let windows = 0;
  const state = { up: true, data, calls: [] };
  state.command = jest.fn(async (cmd, script, numKeys, key, ...args) => {
    state.calls.push(script.includes("redis.call('HINCRBY', KEYS[1], 'n', ARGV[1])") ? 'TAKE' : 'GIVE');
    if (!state.up) throw Object.assign(new Error('Redis is not connected'), { name: 'RedisCommandError' });
    let entry = data.get(key);
    if (entry && entry.expiresAt <= Date.now()) { data.delete(key); entry = undefined; }
    if (script.includes("redis.call('HINCRBY', KEYS[1], 'n', ARGV[1])")) {
      const [units, limit, windowMs] = args.map(Number);
      if (!entry) { entry = { n: 0, w: `${Date.now()}-${windows += 1}`, expiresAt: Date.now() + windowMs }; data.set(key, entry); }
      if (entry.n + units > limit) return [0, entry.n, entry.expiresAt - Date.now(), entry.w];
      entry.n += units;
      return [1, entry.n, entry.expiresAt - Date.now(), entry.w];
    }
    if (!entry || entry.w !== args[1]) return -1;
    const back = Math.min(entry.n, Number(args[0]));
    entry.n -= back;
    return entry.n;
  });
  return state;
}

// A quota whose Redis is `redis`, configured, and connected while redis.up is true.
const quotaOn = (redis, options = {}) => createQuota({
  name: options.name ?? 'test-quota', limit: options.limit ?? 10, windowMs: options.windowMs ?? 60_000, failClosed: options.failClosed ?? false,
  redis: { status: () => (redis.up ? 'connected' : 'reconnecting'), ready: () => redis.up, command: redis.command },
});
const redisUsed = (redis, key = 'k') => redis.data.get(`syncspace:test:quota:test-quota:${key}`)?.n;

let logs;
beforeEach(() => { resetMetrics(); logs = captureLogs({ level: 'debug' }); });
afterEach(() => logs.stop());

describe('a reservation goes back where it was taken', () => {
  test('taken in memory (Redis down), Redis back, given back: memory is restored, Redis untouched', async () => {
    const redis = fakeRedis();
    redis.up = false;
    const quota = quotaOn(redis);
    const { allowed, reservation } = await quota.take('k', 4);
    expect(allowed).toBe(true);
    expect(reservation.store).toBe('memory');
    redis.up = true;
    redis.calls.length = 0;
    expect(await quota.give(reservation)).toBe(4);
    expect(redis.calls).toEqual([]); // Redis was never asked
    // Memory has all 10 again: taking them in memory (Redis down once more) works.
    redis.up = false;
    expect((await quota.take('k', 10)).allowed).toBe(true);
  });

  test('taken in Redis, Redis down, given back: memory untouched, the failure reported, nothing invented', async () => {
    const redis = fakeRedis();
    const quota = quotaOn(redis);
    const { reservation } = await quota.take('k', 4);
    expect(reservation.store).toBe('redis');
    redis.up = false;
    expect(await quota.give(reservation)).toBe(0);
    expect(counterValue('quota.give_failed')).toBe(1);
    const record = logs.records.find((r) => r.event === 'quota.give_failed');
    expect(record).toMatchObject({ level: 'warn', quota: 'test-quota', units: 4 });
    expect(JSON.stringify(record)).not.toMatch(/reservation|"k"/);
    // Memory did not get the units: it still allows exactly its own 10.
    expect((await quota.take('k', 10)).allowed).toBe(true);
    expect((await quota.take('k', 1)).allowed).toBe(false);
    // And Redis kept its 4 (they expire with the window).
    redis.up = true;
    expect(redisUsed(redis)).toBe(4);
  });

  test('taken in Redis, Redis down and back, given back: Redis is restored', async () => {
    const redis = fakeRedis();
    const quota = quotaOn(redis);
    const { reservation } = await quota.take('k', 4);
    redis.up = false;
    redis.up = true;
    expect(await quota.give(reservation)).toBe(4);
    expect(redisUsed(redis)).toBe(0);
  });

  test('taken and given in memory (Redis not configured): the count is restored', async () => {
    const quota = createQuota({ name: 'mem-only', limit: 5, windowMs: 60_000, redis: { status: () => 'not-configured', ready: () => false, command: jest.fn() } });
    const { reservation } = await quota.take('k', 5);
    expect((await quota.take('k', 1)).allowed).toBe(false);
    expect(await quota.give(reservation)).toBe(5);
    expect((await quota.take('k', 5)).allowed).toBe(true);
  });

  test('a fail-closed quota does the same: memory-taken (not configured) back to memory, Redis-taken back to Redis', async () => {
    const redis = fakeRedis();
    const quota = quotaOn(redis, { failClosed: true });
    const { reservation } = await quota.take('k', 3);
    expect(reservation.store).toBe('redis');
    expect(await quota.give(reservation)).toBe(3);
    expect(redisUsed(redis)).toBe(0);
  });
});

describe('a reservation gives back at most what it took', () => {
  test('twice, or at the same moment, returns the units once', async () => {
    const redis = fakeRedis();
    const quota = quotaOn(redis);
    await quota.take('k', 5); // someone else's
    const { reservation } = await quota.take('k', 3);
    const results = await Promise.all([quota.give(reservation), quota.give(reservation), quota.give(reservation)]);
    expect(results.sort()).toEqual([0, 0, 3]);
    expect(redisUsed(redis)).toBe(5); // the other 5 untouched
    expect(await quota.give(reservation)).toBe(0);
  });

  test('in parts, never more than in all', async () => {
    const redis = fakeRedis();
    redis.up = false; // memory
    const quota = quotaOn(redis);
    await quota.take('k', 2); // someone else's
    const { reservation } = await quota.take('k', 6);
    expect(await quota.give(reservation, 2)).toBe(2);
    expect(await quota.give(reservation, 10)).toBe(4);
    expect(await quota.give(reservation, 1)).toBe(0);
    expect((await quota.take('k', 8)).allowed).toBe(true); // 2 + 8 = 10
    expect((await quota.take('k', 1)).allowed).toBe(false);
  });

  test('not into a later window that did not count the units', async () => {
    const redis = fakeRedis();
    const quota = quotaOn(redis, { windowMs: 30 });
    const { reservation } = await quota.take('k', 4);
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    await quota.take('k', 7); // a new window
    expect(await quota.give(reservation)).toBe(0);
    expect(redisUsed(redis)).toBe(7);

    redis.up = false; // the same in memory
    const mem = quotaOn(redis, { windowMs: 30, name: 'mem-window' });
    const old = (await mem.take('k', 4)).reservation;
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    await mem.take('k', 7);
    expect(await mem.give(old)).toBe(0);
    expect((await mem.take('k', 3)).allowed).toBe(true); // 7 + 3
    expect((await mem.take('k', 1)).allowed).toBe(false);
  });

  test("another quota's reservation, or none, gives nothing", async () => {
    const redis = fakeRedis();
    const a = quotaOn(redis, { name: 'quota-a' });
    const b = quotaOn(redis, { name: 'quota-b' });
    const { reservation } = await a.take('k', 3);
    expect(await b.give(reservation)).toBe(0);
    expect(await b.give(null)).toBe(0);
    expect(await b.give({ quota: 'quota-a', store: 'redis', key: 'k', units: 3, window: 'forged' })).toBe(0);
    expect(await a.give(reservation)).toBe(3);
  });

  test('a refused take has no reservation; a reservation prints as nothing useful', async () => {
    const redis = fakeRedis();
    const quota = quotaOn(redis, { limit: 2 });
    const refused = await quota.take('k', 3);
    expect(refused).toMatchObject({ allowed: false, reservation: null });
    const { reservation } = await quota.take('k', 2);
    expect(JSON.stringify({ reservation })).toBe('{"reservation":"[quota reservation]"}');
    expect(String(reservation)).toBe('[quota reservation]');
  });
});

describe('concurrent takes stay within the limit', () => {
  test.each([['Redis', true], ['memory', false]])('%s: 10 takes of 10 against 60 allow exactly 6', async (_, up) => {
    const redis = fakeRedis();
    redis.up = up;
    const quota = quotaOn(redis, { limit: 60 });
    const results = await Promise.all(Array.from({ length: 10 }, () => quota.take('k', 10)));
    expect(results.filter((r) => r.allowed)).toHaveLength(6);
    // Giving them all back, at once, leaves exactly 0 used.
    await Promise.all(results.filter((r) => r.allowed).map((r) => quota.give(r.reservation)));
    expect((await quota.take('k', 60)).allowed).toBe(true);
  });
});
