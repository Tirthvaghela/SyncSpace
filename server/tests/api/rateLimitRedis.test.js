import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { connectRedis, disconnectRedis, redisStatus } from '../../src/config/redis.js';
import { authLimits } from '../../src/middleware/authRateLimits.js';
import { SharedRateLimitStore, apiRateLimiter, rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { PasswordResetToken, User } from '../../src/models/index.js';
import { accountEmailQuotas, authBackgroundSettled } from '../../src/services/auth/authService.js';
import { outbox } from '../../src/services/email/emailService.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { captureLogs } from '../../src/utils/logger.js';
import { counterValue, resetMetrics } from '../../src/utils/metrics.js';
import { useTestDatabase } from '../setup/database.js';

// Rate limits counted in Redis (src/middleware/rateLimiter.js), through the real routes and the
// real shared connection (src/config/redis.js), with rate-limit-redis 6.0.2's own Lua scripts
// run by a stand-in for Redis kept in this process. No Redis server is used, and no email leaves
// the process: without RESEND_API_KEY, emails go to the in-memory outbox (emailService.js).

const SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
const PASSWORD = 'correct-horse-battery-9';
const ORIGIN = 'http://localhost:5173';
const HIDDEN = 'Hidden-RL-Pa55word';
const REDIS_URL = `redis://rl-user:${HIDDEN}@cache.internal:6379`;
const LIMITED = { success: false, message: 'Too many requests. Please try again later.' };
const UNAVAILABLE = { success: false, message: 'This is temporarily unavailable. Please try again in a minute.' };

process.env.JWT_ACCESS_SECRET = SECRET;
// Forgot, resend and sign-up finish after answering: wait for that before the database is cleared.
afterEach(() => authBackgroundSettled());
useTestDatabase();
jest.setTimeout(30_000);

// ---------- a stand-in for Redis: the commands rate-limit-redis sends, and connection events ----------

class FakeRedis extends EventEmitter {
  constructor() {
    super();
    this.isOpen = false;
    this.isReady = false;
    this.data = new Map(); // key -> { value, expiresAt }
    this.scripts = new Map(); // sha -> source
    this.commands = [];
    this.mode = 'ok'; // 'ok' | 'error' | 'hang'
  }

  connect() {
    this.isOpen = true;
    return new Promise((resolve) => { this.settle = resolve; });
  }

  succeed() {
    this.isReady = true;
    this.emit('ready');
    this.settle?.(this);
    this.settle = null;
  }

  lose(code = 'ECONNRESET') {
    this.isReady = false;
    this.emit('error', Object.assign(new Error(`connection to ${REDIS_URL} lost`), { code }));
    this.emit('reconnecting');
  }

  // Redis restarted: scripts and keys are gone.
  restart() {
    this.data.clear();
    this.scripts.clear();
    this.succeed();
  }

  async close() { this.isOpen = false; this.isReady = false; this.emit('end'); }

  destroy() { this.isOpen = false; this.isReady = false; this.emit('end'); this.settle?.(this); }

  #live(key) {
    const entry = this.data.get(key);
    if (entry && entry.expiresAt <= Date.now()) { this.data.delete(key); return undefined; }
    return entry;
  }

  sendCommand(args) {
    this.commands.push(args[0] === 'EVALSHA' ? `EVALSHA ${args[3]}` : args.slice(0, 2).join(' '));
    if (!this.isReady) return Promise.reject(new Error('The client is closed'));
    if (this.mode === 'hang') return new Promise(() => {});
    if (this.mode === 'error') return Promise.reject(new Error(`OOM command not allowed (${REDIS_URL})`));
    const [command, ...rest] = args;
    if (command === 'SCRIPT' && rest[0] === 'LOAD') {
      const sha = createHash('sha1').update(rest[1]).digest('hex');
      this.scripts.set(sha, rest[1]);
      return Promise.resolve(sha);
    }
    if (command === 'EVALSHA') {
      const [sha, , key, windowMs] = rest;
      const script = this.scripts.get(sha);
      if (!script) return Promise.reject(new Error('NOSCRIPT No matching script. Please use EVAL.'));
      const entry = this.#live(key);
      if (script.includes('INCR')) {
        if (!entry) {
          this.data.set(key, { value: 1, expiresAt: Date.now() + Number(windowMs) });
          return Promise.resolve([1, Number(windowMs)]);
        }
        entry.value += 1;
        return Promise.resolve([entry.value, entry.expiresAt - Date.now()]);
      }
      return Promise.resolve(entry ? [String(entry.value), entry.expiresAt - Date.now()] : [false, -2]);
    }
    // The quotas' scripts (src/services/rateQuotas.js): a hash { n, w } per key, w the window's id.
    if (command === 'EVAL') {
      const [script, , key, ...rest] = [...args.slice(1)];
      const entry = this.#live(key);
      if (script.includes("redis.call('HINCRBY', KEYS[1], 'n', ARGV[1])")) {
        const [units, limit, windowMs] = rest.map(Number);
        const current = entry ?? { value: 0, expiresAt: Date.now() + windowMs, window: `w${this.windows = (this.windows ?? 0) + 1}` };
        this.data.set(key, current);
        if (current.value + units > limit) return Promise.resolve([0, current.value, current.expiresAt - Date.now(), current.window]);
        current.value += units;
        return Promise.resolve([1, current.value, current.expiresAt - Date.now(), current.window]);
      }
      if (!entry || entry.window !== rest[1]) return Promise.resolve(-1);
      entry.value -= Math.min(entry.value, Number(rest[0]));
      return Promise.resolve(entry.value);
    }
    if (command === 'DECR') { const entry = this.#live(rest[0]); if (entry) entry.value -= 1; return Promise.resolve(entry?.value ?? -1); }
    if (command === 'DEL') return Promise.resolve(this.data.delete(rest[0]) ? 1 : 0);
    return Promise.reject(new Error(`ERR unknown command ${command}`));
  }

  keys(prefix) { return [...this.data.keys()].filter((k) => k.startsWith(prefix)); }

  hits(prefix) { return this.keys(prefix).reduce((sum, k) => sum + this.data.get(k).value, 0); }
}

let fake;
let logs;
// Connects the shared client to a fresh stand-in. `up: false` leaves it retrying, as when Redis is
// unreachable at startup.
async function useRedis({ up = true } = {}) {
  fake = new FakeRedis();
  const pending = connectRedis({ url: REDIS_URL, createClient: () => fake, startupWaitMs: 20 });
  if (up) fake.succeed();
  else fake.lose('ECONNREFUSED');
  await pending;
  return fake;
}

beforeEach(async () => {
  outbox.length = 0;
  resetMetrics();
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  for (const quota of Object.values(accountEmailQuotas)) quota.reset();
  logs = captureLogs({ level: 'debug' });
});
afterEach(async () => {
  await disconnectRedis();
  await connectRedis({ url: '' }); // back to "not configured"
  logs.stop();
});

const post = (path, body) => request(app).post(`/api/auth${path}`).set('Origin', ORIGIN).send(body);
const tick = () => new Promise((resolve) => { setImmediate(resolve); });
const prefix = (name) => `syncspace:test:rl:${name}:`;
async function account(email = 'mimansa@team3.dev') {
  return User.create({ name: 'Mimansa Test', firstName: 'Mimansa', initials: 'MT', email, passwordHash: await hashPassword(PASSWORD), color: 'var(--user-3)', verified: true });
}
const expectNoSecrets = (text) => { for (const part of [HIDDEN, 'rl-user', 'cache.internal', 'redis://', 'OOM']) expect(text).not.toContain(part); };

// ---------- tests ----------

describe('every limiter keeps its settings', () => {
  test('names, prefixes, limits and which ones fail closed', () => {
    const stores = rateLimitStores.map((s) => [s.name, s.prefix, s.failClosed]);
    expect(stores).toEqual(expect.arrayContaining([
      ['api', 'syncspace:test:rl:api:', false],
      ['auth-login', 'syncspace:test:rl:auth-login:', false],
      ['auth-signup', 'syncspace:test:rl:auth-signup:', true],
      ['auth-email', 'syncspace:test:rl:auth-email:', true],
      ['auth-token', 'syncspace:test:rl:auth-token:', false],
      ['auth-session', 'syncspace:test:rl:auth-session:', false],
    ]));
    // One store per limiter, each prefix once.
    expect(new Set(rateLimitStores).size).toBe(rateLimitStores.length);
    expect(new Set(rateLimitStores.map((s) => s.prefix)).size).toBe(rateLimitStores.length);
    expect(authLimits.email.store.failClosed).toBe(true);
    expect(apiRateLimiter.store.failClosed).toBe(false);
  });
});

describe('Redis not configured', () => {
  test('limits count in memory as before, email limits included: same thresholds, headers and body', async () => {
    expect(redisStatus()).toBe('not-configured');
    const responses = [];
    for (let i = 0; i < 6; i += 1) responses.push(await post('/forgot', { email: `p${i}@team3.dev` }));
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 429]);
    expect(responses[5].body).toEqual(LIMITED);
    expect(responses[0].headers.ratelimit).toMatch(/r=4; t=900$/);
    expect(responses[0].headers['ratelimit-policy']).toMatch(/q=5; w=900/);
    expect(responses[0].headers).not.toHaveProperty('x-ratelimit-limit');
  });
});

describe('Redis connected', () => {
  test('counts in Redis under the limiter prefix: the 6th email request from one address is refused, and only 5 emails were sent', async () => {
    await useRedis();
    // Five accounts, one request each: the limit per IP (5), not the one per address (3), decides.
    for (let i = 0; i < 6; i += 1) await account(`p${i}@team3.dev`);
    const statuses = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await post('/forgot', { email: `p${i}@team3.dev` })).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    await authBackgroundSettled();
    expect(outbox).toHaveLength(5);
    expect(fake.hits(prefix('auth-email'))).toBe(6);
    expect(fake.hits(prefix('api'))).toBe(6); // the general API limit is shared too
    expect(await authLimits.email.store.memory.get(fake.keys(prefix('auth-email'))[0].slice(prefix('auth-email').length))).toBeUndefined();
  });

  test('same headers and body as the in-memory limits', async () => {
    await useRedis();
    const first = await post('/forgot', { email: 'nobody@team3.dev' }).expect(200);
    expect(first.headers['ratelimit-policy']).toMatch(/q=5; w=900/);
    expect(first.headers.ratelimit).toMatch(/r=4; t=900$/);
    for (let i = 0; i < 4; i += 1) await post('/forgot', { email: 'nobody@team3.dev' });
    const refused = await post('/forgot', { email: 'nobody@team3.dev' }).expect(429);
    expect(refused.body).toEqual(LIMITED);
    expect(refused.headers.ratelimit).toMatch(/r=0; t=\d+$/);
  });

  test('a limit counted in Redis holds across instances: counts already there are respected', async () => {
    await useRedis();
    // Another instance has used up this address's email allowance.
    await post('/forgot', { email: 'nobody@team3.dev' }).expect(200);
    const [key] = fake.keys(prefix('auth-email'));
    fake.data.get(key).value = 5;
    await post('/forgot', { email: 'nobody@team3.dev' }).expect(429);
  });
});

describe('Redis unavailable at startup', () => {
  test('non-email limits count in memory; email routes answer 503 and send nothing', async () => {
    await useRedis({ up: false });
    expect(redisStatus()).toBe('reconnecting');
    await account();
    // Log in: counted in memory, works as usual.
    const login = await post('/login', { email: 'mimansa@team3.dev', password: PASSWORD });
    expect(login.status).toBe(200);
    expect(login.headers['ratelimit-policy']).toMatch(/q=20; w=900/);
    // Every email-sending route refuses, before doing anything.
    const forgot = await post('/forgot', { email: 'mimansa@team3.dev' });
    expect(forgot.status).toBe(503);
    expect(forgot.body).toEqual(UNAVAILABLE);
    expect(forgot.headers['retry-after']).toBe('30');
    expect((await post('/verify/resend', { email: 'mimansa@team3.dev' })).status).toBe(503);
    expect((await post('/signup', { name: 'New Person', email: 'new@team3.dev', password: PASSWORD })).status).toBe(503);
    const invites = await request(app).post('/api/workspace/invites').send({ invites: [{ email: 'x@team3.dev', role: 'member' }] });
    expect(invites.status).toBe(503); // refused before sign-in is even checked
    const resend = await request(app).post('/api/workspace/invitations/abc/resend');
    expect(resend.status).toBe(503);
    await authBackgroundSettled();
    expect(outbox).toEqual([]);
    expect(await PasswordResetToken.countDocuments()).toBe(0);
    expect(await User.countDocuments({ email: 'new@team3.dev' })).toBe(0);
    expect(counterValue('rate_limit.refused_unavailable')).toBe(5);
    expect(fake.commands.filter((c) => c.startsWith('EVALSHA'))).toEqual([]); // nothing reached Redis
  });
});

describe('Redis lost while running, and back', () => {
  test('email routes fail closed at once, the rest fall back, and both recover without a restart', async () => {
    const redis = await useRedis();
    await account();
    await post('/forgot', { email: 'mimansa@team3.dev' }).expect(200);
    await post('/login', { email: 'mimansa@team3.dev', password: PASSWORD }).expect(200);
    expect(fake.hits(prefix('auth-email'))).toBe(1);

    redis.lose();
    expect(redisStatus()).toBe('reconnecting');
    const started = Date.now();
    await post('/forgot', { email: 'mimansa@team3.dev' }).expect(503);
    expect(Date.now() - started).toBeLessThan(500); // at once, not after a timeout
    await post('/login', { email: 'mimansa@team3.dev', password: PASSWORD }).expect(200); // in memory
    expect(logs.records.filter((r) => r.event === 'rate_limit.redis_unavailable')).toHaveLength(1);

    // Redis restarts with nothing in it: the scripts are loaded again and counting resumes.
    redis.restart();
    expect(redisStatus()).toBe('connected');
    await post('/forgot', { email: 'mimansa@team3.dev' }).expect(200);
    expect(fake.hits(prefix('auth-email'))).toBe(1);
    expect(fake.commands.filter((c) => c === 'SCRIPT LOAD').length).toBeGreaterThan(0);
    expect(logs.records.map((r) => r.event)).toContain('rate_limit.redis_resumed');
    await authBackgroundSettled();
    expect(outbox.filter((e) => e.to === 'mimansa@team3.dev')).toHaveLength(2); // the 503 sent none
  });

  test('reconnecting adds no stores, listeners or second clients', async () => {
    const before = rateLimitStores.length;
    const redis = await useRedis();
    const listeners = redis.eventNames().map((name) => [name, redis.listenerCount(name)]);
    for (let i = 0; i < 3; i += 1) {
      redis.lose();
      await post('/forgot', { email: 'nobody@team3.dev' }).expect(503);
      redis.succeed();
      await post('/forgot', { email: 'nobody@team3.dev' }).expect(200);
    }
    expect(rateLimitStores.length).toBe(before);
    expect(redis.eventNames().map((name) => [name, redis.listenerCount(name)])).toEqual(listeners);
    // Each request counted once, in Redis or nowhere (the 503s), never in both.
    expect(fake.hits(prefix('auth-email'))).toBe(3);
  });
});

describe('Redis errors while connected', () => {
  test('a failing command: email blocked with 503, other limits counted in memory, nothing leaked', async () => {
    await useRedis();
    await account();
    fake.mode = 'error';
    const forgot = await post('/forgot', { email: 'mimansa@team3.dev' });
    expect(forgot.status).toBe(503);
    expect(forgot.body).toEqual(UNAVAILABLE);
    const login = await post('/login', { email: 'mimansa@team3.dev', password: PASSWORD });
    expect(login.status).toBe(200);
    await authBackgroundSettled();
    expect(outbox).toEqual([]);
    expectNoSecrets(JSON.stringify(forgot.body) + JSON.stringify(forgot.headers) + JSON.stringify(login.headers));
    expectNoSecrets(logs.text());
    expect(counterValue('rate_limit.memory_fallback')).toBeGreaterThan(0);
  });

  test('a command Redis never answers: email refused after a second, never let through', async () => {
    await useRedis();
    await account();
    fake.mode = 'hang';
    const started = Date.now();
    const forgot = await post('/forgot', { email: 'mimansa@team3.dev' });
    expect(forgot.status).toBe(503);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    await authBackgroundSettled();
    expect(outbox).toEqual([]);
  });

  test('no unhandled rejections from a store failure', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      await useRedis();
      fake.mode = 'error';
      await post('/forgot', { email: 'nobody@team3.dev' }).expect(503);
      await post('/login', { email: 'nobody@team3.dev', password: 'wrong-password-1' });
      fake.mode = 'hang';
      await post('/forgot', { email: 'nobody@team3.dev' }).expect(503);
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('the store on its own', () => {
  const memoryRedis = () => {
    const calls = [];
    return { calls, store: { init: async () => {}, increment: async (k) => { calls.push(k); return { totalHits: 1, resetTime: new Date() }; }, get: async () => undefined, decrement: async () => {}, resetKey: async () => {} } };
  };

  test.each([
    ['not-configured', false, false, 'memory'],
    ['not-configured', true, false, 'memory'],
    ['connected', true, false, 'redis'],
    ['connected', true, true, 'redis'],
    ['reconnecting', false, false, 'memory'],
    ['reconnecting', false, true, 'unavailable'],
    ['connecting', false, true, 'unavailable'],
    ['disconnected', false, true, 'unavailable'],
  ])('status %s, ready %s, failClosed %s: %s', (status, ready, failClosed, mode) => {
    const store = new SharedRateLimitStore({ name: `unit-${status}-${ready}-${failClosed}`, failClosed, redis: { status: () => status, ready: () => ready, store: memoryRedis().store } });
    expect(store.mode()).toBe(mode);
  });

  test('a request refused for an unavailable limit is not counted anywhere', async () => {
    const redis = memoryRedis();
    const store = new SharedRateLimitStore({ name: 'unit-refused', failClosed: true, redis: { status: () => 'reconnecting', ready: () => false, store: redis.store } });
    store.init({ windowMs: 1000 });
    await expect(store.increment('k')).rejects.toMatchObject({ status: 503 });
    expect(redis.calls).toEqual([]);
    expect(await store.memory.get('k')).toBeUndefined();
  });
});
