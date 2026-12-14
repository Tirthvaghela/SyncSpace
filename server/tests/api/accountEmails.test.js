import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { connectRedis, disconnectRedis } from '../../src/config/redis.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { PasswordResetToken, User, VerificationToken } from '../../src/models/index.js';
import {
  ACCOUNT_EMAIL_LIMITS, MAX_LIVE_TOKENS, accountEmailQuotas, authBackgroundSettled, forgotPassword, resendVerification,
} from '../../src/services/auth/authService.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { EmailDeliveryError, deliveryFailed, outbox, sendEmail } from '../../src/services/email/emailService.js';
import { captureLogs } from '../../src/utils/logger.js';
import { counterValue, resetMetrics } from '../../src/utils/metrics.js';
import { hashToken } from '../../src/utils/tokenHash.js';
import { useTestDatabase } from '../setup/database.js';

// H1: emails to an account (src/services/auth/authService.js). Sign-up, password reset and resending
// the verification link answer at once; the account's emails are sent afterwards, each counted
// against that account's own quota (reset 3, verification 3, "already registered" notice 1, per
// hour), and skipped silently over it. There is no limit per address any more, so a stranger can
// no longer get the owner refused, and an earlier link keeps working (up to three per kind).
// Redis is a stand-in kept in this process (it runs the quota and rate-limit scripts' logic); no
// Redis server is used. No email leaves the process: emails go to the in-memory outbox, or, for
// the delivery-failure tests, to a replaced fetch.

const SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
const PASSWORD = 'correct-horse-battery-9';
const ORIGIN = 'http://localhost:5173';
const HIDDEN = 'Hidden-H1-Pa55';
const REDIS_URL = `redis://h1:${HIDDEN}@cache.internal:6379`;
const RESET = 'Reset your SyncSpace password';
const VERIFY = 'Verify your SyncSpace email';
const NOTICE = 'You already have a SyncSpace account';
const PRODUCTION = { NODE_ENV: 'production', RESEND_API_KEY: 're_test_only_not_a_real_key', EMAIL_FROM: 'SyncSpace <no-reply@syncspace.test>' };

process.env.JWT_ACCESS_SECRET = SECRET;
// Wait for the work done after each answer before the database is cleared (declared first, so it
// runs before useTestDatabase's clean-up).
afterEach(() => authBackgroundSettled());
useTestDatabase();
jest.setTimeout(60_000);

// ---------- a stand-in for Redis: the rate-limit and quota scripts' logic ----------

class FakeRedis extends EventEmitter {
  constructor() {
    super();
    this.isOpen = false;
    this.isReady = false;
    this.data = new Map();
    this.scripts = new Map();
    this.failing = null;
  }

  connect() { this.isOpen = true; return new Promise((resolve) => { this.settle = resolve; }); }

  succeed() { this.isReady = true; this.emit('ready'); this.settle?.(this); this.settle = null; }

  async close() { this.isOpen = false; this.isReady = false; this.emit('end'); }

  destroy() { this.isOpen = false; this.isReady = false; this.emit('end'); this.settle?.(this); }

  entry(key) {
    const found = this.data.get(key);
    if (found && found.expiresAt <= Date.now()) { this.data.delete(key); return undefined; }
    return found;
  }

  run(script, key, args) {
    const found = this.entry(key);
    if (script.includes("redis.call('HINCRBY', KEYS[1], 'n', ARGV[1])")) {
      const [units, limit, windowMs] = args.map(Number);
      const current = found ?? { value: 0, expiresAt: Date.now() + windowMs, window: `w${this.windows = (this.windows ?? 0) + 1}` };
      this.data.set(key, current);
      if (current.value + units > limit) return [0, current.value, current.expiresAt - Date.now(), current.window];
      current.value += units;
      return [1, current.value, current.expiresAt - Date.now(), current.window];
    }
    if (script.includes("redis.call('HGET', KEYS[1], 'w') ~= ARGV[2]")) {
      if (!found || found.window !== args[1]) return -1;
      found.value -= Math.min(found.value, Number(args[0]));
      return found.value;
    }
    if (script.includes('INCR')) {
      const windowMs = Number(args[0]);
      if (!found) { this.data.set(key, { value: 1, expiresAt: Date.now() + windowMs }); return [1, windowMs]; }
      found.value += 1;
      return [found.value, found.expiresAt - Date.now()];
    }
    return found ? [String(found.value), found.expiresAt - Date.now()] : [false, -2];
  }

  sendCommand(args) {
    if (!this.isReady) return Promise.reject(new Error('The client is closed'));
    if (this.failing?.(args)) return Promise.reject(new Error(`ERR failing on purpose (${REDIS_URL})`));
    const [command, ...rest] = args;
    if (command === 'SCRIPT') {
      const sha = createHash('sha1').update(rest[1]).digest('hex');
      this.scripts.set(sha, rest[1]);
      return Promise.resolve(sha);
    }
    if (command === 'EVALSHA') {
      const script = this.scripts.get(rest[0]);
      if (!script) return Promise.reject(new Error('NOSCRIPT No matching script.'));
      return Promise.resolve(this.run(script, rest[2], rest.slice(3)));
    }
    if (command === 'EVAL') return Promise.resolve(this.run(rest[0], rest[2], rest.slice(3)));
    if (command === 'DEL') return Promise.resolve(this.data.delete(rest[0]) ? 1 : 0);
    return Promise.reject(new Error(`ERR unknown command ${command}`));
  }
}

let fake = null;
async function useRedis() {
  fake = new FakeRedis();
  const pending = connectRedis({ url: REDIS_URL, createClient: () => fake, startupWaitMs: 20 });
  fake.succeed();
  await pending;
  return fake;
}

let logs;
let passwordHash;
let unhandled;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  outbox.length = 0;
  resetMetrics();
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  for (const quota of Object.values(accountEmailQuotas)) quota.reset();
  logs = captureLogs({ level: 'debug' });
  unhandled = jest.fn();
  process.on('unhandledRejection', unhandled);
});
afterEach(async () => {
  await authBackgroundSettled();
  await disconnectRedis();
  await connectRedis({ url: '' });
  fake = null;
  logs.stop();
  jest.restoreAllMocks();
  process.off('unhandledRejection', unhandled);
  expect(unhandled).not.toHaveBeenCalled();
});

const post = (path, body) => request(app).post(`/api/auth${path}`).set('Origin', ORIGIN).send(body);
const account = (email, extra = {}) => User.create({ name: 'Ada Test', firstName: 'Ada', initials: 'AT', email, passwordHash, color: 'var(--user-1)', verified: true, ...extra });
const mails = (to, subject) => outbox.filter((m) => m.to === to && m.subject === subject);
// The routes' limits per IP (5 a quarter-hour for these) would refuse before a quota can be shown;
// every test request comes from one IP, so they start again where a test needs more requests.
const freshIp = async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  if (fake) for (const key of [...fake.data.keys()]) if (key.includes(':rl:')) fake.data.delete(key);
};
const linkIn = (message, pattern) => pattern.exec(message.text)?.[1];
const resetLinks = (to) => mails(to, RESET).map((m) => linkIn(m, /\/reset\/([\w-]+)/)).reverse(); // oldest first
const verifyLinks = (to) => mails(to, VERIFY).map((m) => linkIn(m, /\/verify\?token=([\w-]+)/)).reverse();
const live = async (Model, user) => (await Model.find({ user: user._id }).select('+tokenHash')).map((t) => t.tokenHash);
const timed = async (work) => { const started = Date.now(); const value = await work(); return { value, ms: Date.now() - started }; };

function useProvider(respond) {
  const saved = Object.fromEntries(Object.keys(PRODUCTION).map((key) => [key, process.env[key]]));
  Object.assign(process.env, PRODUCTION);
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(respond);
  return { fetch, restore: () => Object.assign(process.env, saved) };
}

// =============================================================================================
// Quotas per account
// =============================================================================================

describe('each account has its own email quotas', () => {
  test(`password reset: ${ACCOUNT_EMAIL_LIMITS.reset} an hour; the 4th is skipped silently, with the same answer`, async () => {
    await account('ada@team3.dev');
    const answers = [];
    for (let i = 0; i < 4; i += 1) answers.push(await post('/forgot', { email: 'ada@team3.dev' }));
    for (const a of answers) expect([a.status, a.body]).toEqual([200, answers[0].body]);
    await authBackgroundSettled();
    expect(mails('ada@team3.dev', RESET)).toHaveLength(3);
    expect(counterValue('auth.email_skipped.over-quota')).toBe(1);
    const record = logs.records.find((r) => r.event === 'auth.email_skipped');
    expect(record).toMatchObject({ kind: 'reset', reason: 'over-quota', userId: expect.any(String) });
    expect(logs.text()).not.toContain('ada@team3.dev');
  });

  test(`verification: ${ACCOUNT_EMAIL_LIMITS.verification} an hour; the 4th is skipped silently`, async () => {
    await account('new@team3.dev', { verified: false });
    for (let i = 0; i < 4; i += 1) await post('/verify/resend', { email: 'new@team3.dev' }).expect(200);
    await authBackgroundSettled();
    expect(mails('new@team3.dev', VERIFY)).toHaveLength(3);
  });

  test(`"already registered" notice: ${ACCOUNT_EMAIL_LIMITS.notice} an hour; the 2nd is skipped silently`, async () => {
    await account('ada@team3.dev');
    const first = await post('/signup', { name: 'Someone', email: 'ada@team3.dev', password: PASSWORD }).expect(201);
    const second = await post('/signup', { name: 'Someone', email: 'ada@team3.dev', password: PASSWORD }).expect(201);
    expect(second.body).toEqual(first.body);
    await authBackgroundSettled();
    expect(mails('ada@team3.dev', NOTICE)).toHaveLength(1);
  });

  test('the three quotas are independent', async () => {
    await account('new@team3.dev', { verified: false });
    for (let i = 0; i < 4; i += 1) await post('/forgot', { email: 'new@team3.dev' }).expect(200);
    await freshIp();
    for (let i = 0; i < 4; i += 1) await post('/verify/resend', { email: 'new@team3.dev' }).expect(200);
    for (let i = 0; i < 2; i += 1) await post('/signup', { name: 'Someone', email: 'new@team3.dev', password: PASSWORD }).expect(201);
    await authBackgroundSettled();
    expect([mails('new@team3.dev', RESET).length, mails('new@team3.dev', VERIFY).length, mails('new@team3.dev', NOTICE).length]).toEqual([3, 3, 1]);
  });

  test('requests for an address with no account count nothing', async () => {
    const redis = await useRedis();
    for (let i = 0; i < 4; i += 1) await post('/forgot', { email: 'later@team3.dev' }).expect(200);
    await freshIp();
    for (let i = 0; i < 4; i += 1) await post('/verify/resend', { email: 'later@team3.dev' }).expect(200);
    await authBackgroundSettled();
    expect([...redis.data.keys()].filter((k) => k.includes(':quota:account-email'))).toEqual([]);
    expect(outbox).toEqual([]);
    // The address gets an account: its quota is whole.
    const user = await account('later@team3.dev');
    await freshIp();
    for (let i = 0; i < 3; i += 1) await post('/forgot', { email: 'later@team3.dev' }).expect(200);
    await authBackgroundSettled();
    expect(mails('later@team3.dev', RESET)).toHaveLength(3);
    // Counted in Redis by account id, never by address.
    const keys = [...redis.data.keys()].filter((k) => k.includes(':quota:account-email'));
    expect(keys).toEqual([`syncspace:test:quota:account-email-reset:${user._id}`]);
    for (const key of redis.data.keys()) expect(key).not.toMatch(/later|team3|@/);
  });

  test("the H1 attack: a stranger's requests never get the owner refused, and the owner's links keep working", async () => {
    await account('victim@team3.dev');
    // A stranger, from anywhere, asks three times: three emails reach the owner's inbox.
    for (let i = 0; i < 3; i += 1) await post('/forgot', { email: 'victim@team3.dev' }).expect(200);
    // The owner asks: the same answer as ever, never a 429. No fourth email this hour...
    const owner = await post('/forgot', { email: 'victim@team3.dev' });
    expect(owner.status).toBe(200);
    expect(owner.body).toEqual({ success: true, message: 'If an account exists for that email, a reset link is on its way.', data: null });
    await authBackgroundSettled();
    const links = resetLinks('victim@team3.dev');
    expect(links).toHaveLength(3);
    // ...but every one already sent still works (none was voided by a later request).
    expect(await PasswordResetToken.countDocuments()).toBe(3);
    await post('/reset', { token: links[0], password: 'a-brand-new-password-1' }).expect(200);
  });

  test.each([['in memory', false], ['in Redis', true]])('concurrent requests cannot pass the quota (%s)', async (_, redis) => {
    if (redis) await useRedis();
    const user = await account('ada@team3.dev', { verified: false });
    // Through the service directly, all at once (the per-IP limit would refuse the extras first).
    await Promise.all(Array.from({ length: 10 }, () => forgotPassword({ email: 'ada@team3.dev' })));
    await Promise.all(Array.from({ length: 10 }, () => resendVerification({ email: 'ada@team3.dev' })));
    await authBackgroundSettled();
    expect(mails('ada@team3.dev', RESET)).toHaveLength(3);
    expect(mails('ada@team3.dev', VERIFY)).toHaveLength(3);
    expect(await live(PasswordResetToken, user)).toHaveLength(3);
    expect(await live(VerificationToken, user)).toHaveLength(3);
  });
});

// =============================================================================================
// Delivery failures
// =============================================================================================

describe('when an email fails', () => {
  test('which failures are certain: the provider never reached, or a refusal; everything else is uncertain', async () => {
    const message = { to: 'x@team3.dev', subject: 'S', text: 'T' };
    const outcome = async (respond) => {
      const { restore } = useProvider(respond);
      try {
        await sendEmail(message);
        return 'sent';
      } catch (error) {
        expect(error).toBeInstanceOf(EmailDeliveryError);
        return deliveryFailed(error) ? 'failed' : 'unknown';
      } finally {
        restore();
        jest.restoreAllMocks();
      }
    };
    const networkError = (code) => async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) }); };
    expect(await outcome(async () => new Response('{}', { status: 200 }))).toBe('sent');
    expect(await outcome(async () => new Response('{}', { status: 422 }))).toBe('failed');
    expect(await outcome(async () => new Response('{}', { status: 429 }))).toBe('failed');
    expect(await outcome(networkError('ECONNREFUSED'))).toBe('failed');
    expect(await outcome(networkError('ENOTFOUND'))).toBe('failed');
    expect(await outcome(async () => new Response('{}', { status: 500 }))).toBe('unknown');
    expect(await outcome(async () => new Response('{}', { status: 503 }))).toBe('unknown');
    expect(await outcome(networkError('ECONNRESET'))).toBe('unknown');
    expect(await outcome(async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); })).toBe('unknown');
  });

  test('a certain failure gives the unit back and removes its link', async () => {
    const user = await account('ada@team3.dev');
    const { fetch, restore } = useProvider(async () => new Response('{}', { status: 422 }));
    try {
      await post('/forgot', { email: 'ada@team3.dev' }).expect(200);
      await authBackgroundSettled();
    } finally {
      restore();
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await PasswordResetToken.countDocuments()).toBe(0);
    expect(counterValue('auth.email_failed')).toBe(1);
    // All three of the hour's units are there again.
    expect((await accountEmailQuotas.reset.take(String(user._id), 3)).allowed).toBe(true);
  });

  test.each([
    ['a provider error (5xx)', async () => new Response('{}', { status: 502 })],
    ['a connection reset', async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }); }],
  ])('an uncertain failure (%s) keeps the unit used and the link valid: the email may have arrived', async (_, respond) => {
    const user = await account('ada@team3.dev');
    const { restore } = useProvider(respond);
    try {
      await post('/forgot', { email: 'ada@team3.dev' }).expect(200);
      await authBackgroundSettled();
    } finally {
      restore();
    }
    expect(await PasswordResetToken.countDocuments()).toBe(1);
    expect(counterValue('auth.email_unknown')).toBe(1);
    expect((await accountEmailQuotas.reset.take(String(user._id), 3)).allowed).toBe(false); // never refunded on a guess
    expect((await accountEmailQuotas.reset.take(String(user._id), 2)).allowed).toBe(true);
  });
});

// =============================================================================================
// Redis
// =============================================================================================

describe('with Redis', () => {
  test('quota unavailable when an email is due: not sent, and the answer is unchanged', async () => {
    const redis = await useRedis();
    await account('ada@team3.dev');
    redis.failing = ([command]) => command === 'EVAL'; // the quota fails; the per-IP limit still works
    const known = await post('/forgot', { email: 'ada@team3.dev' });
    const unknown = await post('/forgot', { email: 'nobody@team3.dev' });
    expect([known.status, known.body]).toEqual([unknown.status, unknown.body]);
    expect(known.status).toBe(200);
    await authBackgroundSettled();
    expect(outbox).toEqual([]);
    expect(await PasswordResetToken.countDocuments()).toBe(0);
    expect(logs.records.find((r) => r.event === 'auth.email_skipped')).toMatchObject({ reason: 'quota-unavailable' });
    expect(logs.text()).not.toContain(HIDDEN);
  });

  test('Redis down entirely: the per-IP limits refuse every request alike (503), as before', async () => {
    const redis = await useRedis();
    await account('ada@team3.dev');
    redis.failing = () => true;
    const known = await post('/forgot', { email: 'ada@team3.dev' });
    const unknown = await post('/forgot', { email: 'nobody@team3.dev' });
    expect(known.status).toBe(503);
    expect([known.status, known.body]).toEqual([unknown.status, unknown.body]);
    await authBackgroundSettled();
    expect(outbox).toEqual([]);
  });

  test('counts are kept in Redis when it is connected', async () => {
    const redis = await useRedis();
    const user = await account('ada@team3.dev');
    for (let i = 0; i < 4; i += 1) await post('/forgot', { email: 'ada@team3.dev' }).expect(200);
    await authBackgroundSettled();
    expect(redis.entry(`syncspace:test:quota:account-email-reset:${user._id}`).value).toBe(3);
    expect(mails('ada@team3.dev', RESET)).toHaveLength(3);
  });
});

// =============================================================================================
// Links
// =============================================================================================

describe(`up to ${MAX_LIVE_TOKENS} live links per account and kind`, () => {
  test('a fourth link removes only the oldest; the others keep working', async () => {
    const user = await account('ada@team3.dev');
    for (let i = 0; i < 3; i += 1) await post('/forgot', { email: 'ada@team3.dev' }).expect(200);
    await authBackgroundSettled();
    accountEmailQuotas.reset.reset(); // a new hour
    await freshIp();
    await post('/forgot', { email: 'ada@team3.dev' }).expect(200);
    await authBackgroundSettled();
    const links = resetLinks('ada@team3.dev');
    expect(links).toHaveLength(4);
    const stored = await live(PasswordResetToken, user);
    expect(stored.sort()).toEqual(links.slice(1).map(hashToken).sort()); // the newest three
    await post('/reset', { token: links[0], password: 'a-brand-new-password-1' }).expect(410); // the oldest is gone
  });

  test('a successful reset ends every reset link', async () => {
    const user = await account('ada@team3.dev');
    for (let i = 0; i < 3; i += 1) await post('/forgot', { email: 'ada@team3.dev' }).expect(200);
    await authBackgroundSettled();
    const links = resetLinks('ada@team3.dev');
    await post('/reset', { token: links[1], password: 'a-brand-new-password-1' }).expect(200);
    expect(await live(PasswordResetToken, user)).toEqual([]);
    for (const link of [links[0], links[2]]) await post('/reset', { token: link, password: 'another-new-password-2' }).expect(410);
  });

  test('a successful verification ends every verification link', async () => {
    const user = await account('new@team3.dev', { verified: false });
    for (let i = 0; i < 3; i += 1) await post('/verify/resend', { email: 'new@team3.dev' }).expect(200);
    await authBackgroundSettled();
    const links = verifyLinks('new@team3.dev');
    expect(links).toHaveLength(3);
    await post('/verify', { token: links[2], password: PASSWORD }).expect(200);
    expect(await live(VerificationToken, user)).toEqual([]);
    for (const link of [links[0], links[1]]) await post('/verify', { token: link, password: PASSWORD }).expect(410);
  });

  test('an expired link stays invalid', async () => {
    const user = await account('ada@team3.dev');
    await post('/forgot', { email: 'ada@team3.dev' }).expect(200);
    await authBackgroundSettled();
    await PasswordResetToken.updateMany({ user: user._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await post('/reset', { token: resetLinks('ada@team3.dev')[0], password: 'a-brand-new-password-1' }).expect(410);
  });

  test('reset links work for 60 minutes; verification links still for 24 hours', async () => {
    const user = await account('ada@team3.dev', { verified: false });
    const started = Date.now();
    await post('/forgot', { email: 'ada@team3.dev' }).expect(200);
    await post('/verify/resend', { email: 'ada@team3.dev' }).expect(200);
    await authBackgroundSettled();
    const [reset] = await PasswordResetToken.find({ user: user._id });
    const [verify] = await VerificationToken.find({ user: user._id });
    expect(reset.expiresAt.getTime() - started).toBeGreaterThan(59 * 60_000);
    expect(reset.expiresAt.getTime() - started).toBeLessThanOrEqual(60 * 60_000 + 5_000);
    expect(verify.expiresAt.getTime() - started).toBeGreaterThan(23.9 * 3600_000);
    expect(mails('ada@team3.dev', RESET)[0].text).toContain('It works for 60 minutes.');
  });

  test('links issued at the same moment still leave at most three, the newest', async () => {
    const user = await account('ada@team3.dev');
    // Three existing links, then three more issued at once (a new hour each time).
    for (let i = 0; i < 3; i += 1) await forgotPassword({ email: 'ada@team3.dev' });
    await authBackgroundSettled();
    accountEmailQuotas.reset.reset();
    outbox.length = 0;
    await Promise.all(Array.from({ length: 3 }, () => forgotPassword({ email: 'ada@team3.dev' })));
    await authBackgroundSettled();
    const newest = resetLinks('ada@team3.dev').map(hashToken);
    expect(newest).toHaveLength(3);
    expect((await live(PasswordResetToken, user)).sort()).toEqual(newest.sort());
  });
});

// =============================================================================================
// Answers
// =============================================================================================

describe('answers reveal nothing and wait for nothing', () => {
  test('existing and unknown accounts get the same status and body, on all three routes, and no 429 per address', async () => {
    await account('ada@team3.dev');
    await account('pending@team3.dev', { verified: false });
    const pairs = [
      ['/forgot', { email: 'ada@team3.dev' }, { email: 'nobody@team3.dev' }],
      ['/verify/resend', { email: 'pending@team3.dev' }, { email: 'nobody@team3.dev' }],
      ['/signup', { name: 'Ada', email: 'ada@team3.dev', password: PASSWORD }, { name: 'Ada', email: 'fresh@team3.dev', password: PASSWORD }],
    ];
    for (const [path, known, unknown] of pairs) {
      for (let i = 0; i < 2; i += 1) { // also past the "already registered" quota
        const a = await post(path, known);
        const b = await post(path, unknown);
        expect([a.status, a.body]).toEqual([b.status, { ...b.body, ...(b.body.data?.email && { data: { email: known.email } }) }]);
        expect(a.status).not.toBe(429);
        expect(JSON.stringify(a.body)).not.toMatch(/token|userId|quota|_id/i);
      }
      await freshIp();
    }
  });

  test('the per-IP limits still work', async () => {
    const statuses = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await post('/forgot', { email: `p${i}@team3.dev` })).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  });

  test('the answer does not wait for the account lookup', async () => {
    await account('ada@team3.dev');
    const findOne = User.findOne.bind(User);
    jest.spyOn(User, 'findOne').mockImplementation(async (...args) => {
      await new Promise((resolve) => { setTimeout(resolve, 1500); });
      return findOne(...args);
    });
    for (const [path, body] of [['/forgot', { email: 'ada@team3.dev' }], ['/verify/resend', { email: 'ada@team3.dev' }], ['/signup', { name: 'Ada', email: 'ada@team3.dev', password: PASSWORD }]]) {
      const { value, ms } = await timed(() => post(path, body));
      expect(value.status).toBeLessThan(300);
      expect(ms).toBeLessThan(1000);
    }
    await authBackgroundSettled();
    expect(mails('ada@team3.dev', RESET)).toHaveLength(1); // the work still happened, afterwards
    expect(mails('ada@team3.dev', NOTICE)).toHaveLength(1);
  });

  test('the answer does not wait for the email', async () => {
    await account('ada@team3.dev');
    const { fetch, restore } = useProvider(async () => { await new Promise((resolve) => { setTimeout(resolve, 1500); }); return new Response('{}', { status: 200 }); });
    try {
      const { value, ms } = await timed(() => post('/forgot', { email: 'ada@team3.dev' }));
      expect(value.status).toBe(200);
      expect(ms).toBeLessThan(1000);
      await authBackgroundSettled();
    } finally {
      restore();
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('a failure in the background work is logged, never an unhandled rejection, and the answer is unchanged', async () => {
    jest.spyOn(User, 'findOne').mockImplementationOnce(() => Promise.reject(new Error('database went away')));
    const response = await post('/forgot', { email: 'ada@team3.dev' });
    expect(response.status).toBe(200);
    await authBackgroundSettled();
    expect(counterValue('auth.background_failed')).toBe(1);
    expect(logs.records.find((r) => r.event === 'auth.background_failed')).toMatchObject({ task: 'password reset', level: 'error' });
    // unhandledRejection is checked after every test (afterEach).
  });
});
