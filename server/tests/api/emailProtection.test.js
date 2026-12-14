import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { connectRedis, disconnectRedis } from '../../src/config/redis.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import {
  Board, Card, Invitation, List, Membership, Notification, User, Workspace,
} from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { outbox } from '../../src/services/email/emailService.js';
import { INVITATION_LIMIT_REACHED, invitationEmailQuota } from '../../src/services/invitationService.js';
import { emailNotifications, notificationEmailCooldown, notificationEmailHourly } from '../../src/services/notificationEmail.js';
import { createQuota } from '../../src/services/rateQuotas.js';
import { captureLogs } from '../../src/utils/logger.js';
import { counterValue, resetMetrics } from '../../src/utils/metrics.js';
import { useTestDatabase } from '../setup/database.js';

// The email protections of Redis Phase B, step 6, through the real routes:
// 1. (moved) emails to an account (sign-up, reset, verification) are counted per account since H1:
//    tests/api/accountEmails.test.js;
// 2. 60 invitation emails an hour per workspace, counted per address, and a 10-minute cooldown on
//    resending an invitation (src/services/invitationService.js);
// 3. caps on assignment and mention emails (src/services/notificationEmail.js).
// Redis is a stand-in kept in this process, running rate-limit-redis's scripts and the quota
// scripts (src/services/rateQuotas.js); no Redis server is used. No email leaves the process:
// in tests, emails go to the in-memory outbox.

const SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
const PASSWORD = 'correct-horse-battery-9';
const UNAVAILABLE = { success: false, message: 'This is temporarily unavailable. Please try again in a minute.' };
const HIDDEN = 'Hidden-Step6-Pa55';
const REDIS_URL = `redis://step6:${HIDDEN}@cache.internal:6379`;

process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(60_000);

// ---------- a stand-in for Redis ----------

class FakeRedis extends EventEmitter {
  constructor() {
    super();
    this.isOpen = false;
    this.isReady = false;
    this.data = new Map(); // key -> { value, expiresAt }
    this.scripts = new Map();
    this.failing = null; // null, or a predicate on the command that makes it fail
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
    // The quota's take (src/services/rateQuotas.js, TAKE): a hash { n, w } with a window id.
    if (script.includes("redis.call('HINCRBY', KEYS[1], 'n', ARGV[1])")) {
      const [units, limit, windowMs] = args.map(Number);
      const current = found ?? { value: 0, expiresAt: Date.now() + windowMs, window: `w${this.windows = (this.windows ?? 0) + 1}` };
      this.data.set(key, current);
      if (current.value + units > limit) return [0, current.value, current.expiresAt - Date.now(), current.window];
      current.value += units;
      return [1, current.value, current.expiresAt - Date.now(), current.window];
    }
    // The quota's give (GIVE): only in the window the units were taken in.
    if (script.includes("redis.call('HGET', KEYS[1], 'w') ~= ARGV[2]")) {
      if (!found || found.window !== args[1]) return -1;
      const back = Math.min(found.value, Number(args[0]));
      found.value -= back;
      return found.value;
    }
    if (script.includes('INCR')) { // rate-limit-redis increment
      const windowMs = Number(args[0]);
      if (!found) { this.data.set(key, { value: 1, expiresAt: Date.now() + windowMs }); return [1, windowMs]; }
      found.value += 1;
      return [found.value, found.expiresAt - Date.now()];
    }
    return found ? [String(found.value), found.expiresAt - Date.now()] : [false, -2]; // rate-limit-redis get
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
    if (command === 'DECR') { const e = this.entry(rest[0]); if (e) e.value -= 1; return Promise.resolve(e?.value ?? -1); }
    if (command === 'DEL') return Promise.resolve(this.data.delete(rest[0]) ? 1 : 0);
    return Promise.reject(new Error(`ERR unknown command ${command}`));
  }

  value(key) { return this.entry(key)?.value; }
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
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  outbox.length = 0;
  resetMetrics();
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  for (const quota of [invitationEmailQuota, notificationEmailCooldown, notificationEmailHourly]) quota.reset();
  logs = captureLogs({ level: 'debug' });
});
afterEach(async () => {
  await disconnectRedis();
  await connectRedis({ url: '' });
  fake = null;
  logs.stop();
  jest.restoreAllMocks();
});

const tick = () => new Promise((resolve) => { setImmediate(resolve); });
const mailsTo = (address) => outbox.filter((m) => m.to === address);
let colour = 0;
const person = (first, extra = {}) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
  passwordHash, color: `var(--user-${(colour++ % 8) + 1})`, verified: true, ...extra,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const expectNoAddress = (text, address) => {
  expect(text).not.toContain(address);
  expect(text).not.toContain(HIDDEN);
};

// =============================================================================================
// 2. Workspace invitations
// =============================================================================================

async function workspaceOf(owner, slug) {
  const workspace = await Workspace.create({ name: `Space ${slug}`, slug, badge: 'SP', owner: owner._id });
  await Membership.create({ user: owner._id, workspace: workspace._id, role: 'owner' });
  await User.updateOne({ _id: owner._id }, { activeWorkspace: workspace._id });
  return workspace;
}
let seq = 0;
const mid = () => { seq += 1; return `m_step6_${seq}`; };
const invite = (token, addresses) => request(app).post('/api/workspace/invites').set('Authorization', `Bearer ${token}`)
  .send({ invites: addresses.map((email) => ({ email, role: 'member' })) });
const resend = (token, id) => request(app).post(`/api/workspace/invitations/${id}/resend`).set('Authorization', `Bearer ${token}`).send({ clientMutationId: mid() });
const batch = (tag, n, from = 0) => Array.from({ length: n }, (_, i) => `${tag}${from + i}@guests.dev`);
const quotaKey = (workspace) => `syncspace:test:quota:workspace-invitation-emails:${workspace._id}`;
async function backdate(id, minutes = 11) {
  const { expiresAt } = await Invitation.findById(id, { expiresAt: 1 });
  await Invitation.updateOne({ _id: id }, { $set: { expiresAt: new Date(expiresAt.getTime() - minutes * 60_000) } });
}

describe('60 invitation emails an hour per workspace, counted per address', () => {
  test('a batch of 20 takes 20: the fourth request is refused although only 3 requests came first', async () => {
    const owner = await person('Owner');
    const workspace = await workspaceOf(owner, 'w1');
    const token = await signIn(owner);
    for (let i = 0; i < 3; i += 1) {
      const sent = await invite(token, batch(`b${i}-`, 20)).expect(201);
      expect(sent.body.data.sent).toBe(20);
    }
    const refused = await invite(token, ['late@guests.dev']).expect(429);
    expect(refused.body).toEqual({ success: false, message: INVITATION_LIMIT_REACHED, data: { retryAfter: expect.any(Number) } });
    expect(await Invitation.countDocuments({ workspace: workspace._id })).toBe(60);
    expect(outbox).toHaveLength(50); // the in-memory outbox keeps the latest 50 (emailService.js)
  });

  test('only addresses that get an email count: repeats once, already invited and members not at all', async () => {
    const redis = await useRedis();
    const owner = await person('Owner');
    const workspace = await workspaceOf(owner, 'w2');
    const member = await person('Member');
    await Membership.create({ user: member._id, workspace: workspace._id, role: 'member' });
    const token = await signIn(owner);
    await invite(token, ['dup@guests.dev', ' DUP@guests.dev', 'other@guests.dev']).expect(201);
    expect(redis.value(quotaKey(workspace))).toBe(2);
    const again = await invite(token, ['dup@guests.dev', 'member@team3.dev', 'third@guests.dev']).expect(201);
    expect(again.body.data.invitations.map((i) => i.status)).toEqual(['already_invited', 'already_member', 'invited']);
    expect(redis.value(quotaKey(workspace))).toBe(3);
    expect(outbox).toHaveLength(3);
  });

  test('each workspace has its own hour', async () => {
    const [a, b] = [await person('Alpha'), await person('Beta')];
    await workspaceOf(a, 'wa');
    await workspaceOf(b, 'wb');
    const [ta, tb] = [await signIn(a), await signIn(b)];
    for (let i = 0; i < 3; i += 1) await invite(ta, batch(`a${i}-`, 20)).expect(201);
    await invite(ta, ['x@guests.dev']).expect(429);
    await invite(tb, batch('bb-', 20)).expect(201);
  });

  test.each([['in memory', false], ['in Redis', true]])('concurrent requests never pass 60 (%s)', async (_, redis) => {
    if (redis) await useRedis();
    const owner = await person('Owner');
    const workspace = await workspaceOf(owner, `wc${redis ? 'r' : 'm'}`);
    const token = await signIn(owner);
    const answers = await Promise.all([0, 1, 2, 3].map((i) => invite(token, batch(`c${i}-`, 20))));
    expect(answers.map((r) => r.status).sort()).toEqual([201, 201, 201, 429]);
    expect(answers.reduce((sum, r) => sum + (r.body.data?.sent ?? 0), 0)).toBe(60);
    expect(await Invitation.countDocuments({ workspace: workspace._id })).toBe(60);
  });

  test('Redis failing: 503 before any invitation is created or emailed', async () => {
    const redis = await useRedis();
    const owner = await person('Owner');
    const workspace = await workspaceOf(owner, 'wf');
    const token = await signIn(owner);
    redis.failing = ([command]) => command === 'EVAL'; // the quota fails; the limit per IP still works
    const answer = await invite(token, ['a@guests.dev', 'b@guests.dev']);
    expect(answer.status).toBe(503);
    expect(answer.body).toEqual(UNAVAILABLE);
    expect(await Invitation.countDocuments({ workspace: workspace._id })).toBe(0);
    expect(outbox).toEqual([]);
  });

  test('addresses whose email failed are given back', async () => {
    const redis = await useRedis();
    const owner = await person('Owner');
    const workspace = await workspaceOf(owner, 'wg');
    const token = await signIn(owner);
    const saved = { NODE_ENV: process.env.NODE_ENV, RESEND_API_KEY: process.env.RESEND_API_KEY, EMAIL_FROM: process.env.EMAIL_FROM };
    Object.assign(process.env, { NODE_ENV: 'production', RESEND_API_KEY: 're_test_only_not_a_real_key', EMAIL_FROM: 'SyncSpace <no-reply@syncspace.test>' });
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 500 }));
    try {
      await invite(token, ['a@guests.dev', 'b@guests.dev']).expect(503);
    } finally {
      Object.assign(process.env, saved);
    }
    expect(fetch).toHaveBeenCalledTimes(2); // a stand-in for Resend; nothing left the process
    expect(redis.value(quotaKey(workspace))).toBe(0);
  });
});

describe('units given back after a partial failure', () => {
  test('one of three emails fails: exactly that one unit goes back, to Redis where it was taken', async () => {
    const redis = await useRedis();
    const owner = await person('Owner');
    const workspace = await workspaceOf(owner, 'wpart');
    const token = await signIn(owner);
    const saved = { NODE_ENV: process.env.NODE_ENV, RESEND_API_KEY: process.env.RESEND_API_KEY, EMAIL_FROM: process.env.EMAIL_FROM };
    Object.assign(process.env, { NODE_ENV: 'production', RESEND_API_KEY: 're_test_only_not_a_real_key', EMAIL_FROM: 'SyncSpace <no-reply@syncspace.test>' });
    // A stand-in for Resend: refuses the email to b@, accepts the others. Nothing leaves the process.
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => new Response('{}', { status: JSON.parse(init.body).to[0] === 'b@guests.dev' ? 500 : 200 }));
    let answer;
    try {
      answer = await invite(token, ['a@guests.dev', 'b@guests.dev', 'c@guests.dev']).expect(201);
    } finally {
      Object.assign(process.env, saved);
    }
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(answer.body.data.invitations.map((i) => i.status)).toEqual(['invited', 'failed', 'invited']);
    expect(redis.value(quotaKey(workspace))).toBe(2);
  });

  test('Redis lost before the units go back: they are not given to memory; the failure is counted', async () => {
    const redis = await useRedis();
    const owner = await person('Owner');
    const workspace = await workspaceOf(owner, 'wlost');
    const token = await signIn(owner);
    const saved = { NODE_ENV: process.env.NODE_ENV, RESEND_API_KEY: process.env.RESEND_API_KEY, EMAIL_FROM: process.env.EMAIL_FROM };
    Object.assign(process.env, { NODE_ENV: 'production', RESEND_API_KEY: 're_test_only_not_a_real_key', EMAIL_FROM: 'SyncSpace <no-reply@syncspace.test>' });
    // The email fails, and Redis fails from then on: the units cannot go back.
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => { redis.failing = () => true; return new Response('{}', { status: 500 }); });
    try {
      await invite(token, ['a@guests.dev', 'b@guests.dev']).expect(503);
    } finally {
      Object.assign(process.env, saved);
    }
    redis.failing = null;
    expect(redis.value(quotaKey(workspace))).toBe(2); // kept in Redis; they expire with the hour
    expect(counterValue('quota.give_failed')).toBe(1);
  });
});

describe('a resend waits 10 minutes', () => {
  async function invited() {
    const owner = await person('Owner');
    const workspace = await workspaceOf(owner, `wr${seq}`);
    const token = await signIn(owner);
    await invite(token, ['guest@guests.dev']).expect(201);
    const { _id } = await Invitation.findOne({ workspace: workspace._id });
    outbox.length = 0;
    return { owner, workspace, token, id: String(_id) };
  }

  test('refused (409) within 10 minutes of the last email, with nothing sent; allowed after', async () => {
    const t = await invited();
    const early = await resend(t.token, t.id).expect(409);
    expect(early.body.message).toBe('This invitation was sent less than 10 minutes ago. You can send it again in 10 minutes.');
    expect(early.body.data.retryAfter).toBeGreaterThan(590);
    await backdate(t.id, 5);
    expect((await resend(t.token, t.id).expect(409)).body.message).toContain('in 5 minutes');
    expect(outbox).toEqual([]);
    await backdate(t.id, 6);
    await resend(t.token, t.id).expect(200);
    expect(outbox).toHaveLength(1);
    // And the cooldown starts again from that email.
    await resend(t.token, t.id).expect(409);
    expect(outbox).toHaveLength(1);
  });

  test('five resends at once after the cooldown: one email', async () => {
    const t = await invited();
    await backdate(t.id);
    const answers = await Promise.all(Array.from({ length: 5 }, () => resend(t.token, t.id)));
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409]);
    expect(outbox).toHaveLength(1);
  });

  test('the condition is atomic: a resend that read the invitation before another sent it sends nothing', async () => {
    const t = await invited();
    await backdate(t.id);
    // Another resend lands between this one's read and its update: the update matches nothing.
    const findOneAndUpdate = Invitation.findOneAndUpdate.bind(Invitation);
    jest.spyOn(Invitation, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      await Invitation.updateOne({ _id: t.id }, { $set: { expiresAt: new Date(Date.now() + 7 * 24 * 3600_000) } });
      return findOneAndUpdate(...args);
    });
    expect((await resend(t.token, t.id).expect(409)).body.message).toContain('less than 10 minutes ago');
    expect(outbox).toEqual([]);
  });

  test('a resend counts towards the workspace hour; a refused one does not', async () => {
    const redis = await useRedis();
    const t = await invited();
    expect(redis.value(quotaKey(t.workspace))).toBe(1);
    await resend(t.token, t.id).expect(409);
    expect(redis.value(quotaKey(t.workspace))).toBe(1);
    await backdate(t.id);
    await resend(t.token, t.id).expect(200);
    expect(redis.value(quotaKey(t.workspace))).toBe(2);
    redis.data.get(quotaKey(t.workspace)).value = 60;
    await backdate(t.id);
    expect((await resend(t.token, t.id).expect(429)).body.message).toBe(INVITATION_LIMIT_REACHED);
    expect(outbox).toHaveLength(1);
  });
});

// =============================================================================================
// 3. Assignment and mention emails
// =============================================================================================

async function board() {
  const [owner, ada, bea] = [await person('Owner'), await person('Ada'), await person('Bea')];
  const workspace = await Workspace.create({ name: 'Team', slug: `team-${seq += 1}`, badge: 'TM', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [ada, 'member'], [bea, 'member']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const b = await Board.create({ workspace: workspace._id, name: 'Sprint' });
  const list = await List.create({ board: b._id, name: 'To do', position: 1 });
  const cards = [];
  for (let i = 1; i <= 4; i += 1) cards.push(await Card.create({ displayId: `TND-${i}`, board: b._id, list: list._id, position: i, title: `Card ${i}` }));
  const tokens = { owner: await signIn(owner), ada: await signIn(ada), bea: await signIn(bea) };
  outbox.length = 0;
  return { owner, ada, bea, board: b, cards, tokens };
}
const authed = (call, token) => call.set('Authorization', `Bearer ${token}`);
const assign = (t, displayId, people) => authed(request(app).patch(`/api/cards/${displayId}`), t.tokens.owner).send({ changes: { assigneeIds: people.map((p) => String(p._id)) }, clientMutationId: mid() });
const mention = (t, displayId, text) => authed(request(app).post(`/api/cards/${displayId}/comments`), t.tokens.owner).send({ id: `c_step6_${seq += 1}`, reply: false, clientMutationId: mid(), text });
const inbox = (t, who) => Notification.countDocuments({ recipient: t[who]._id });

describe('assignment and mention email caps', () => {
  test('one email per recipient, card and type every 10 minutes; the in-app notification is still saved', async () => {
    const t = await board();
    await assign(t, 'TND-1', [t.ada]).expect(200);
    await assign(t, 'TND-1', []).expect(200);
    await assign(t, 'TND-1', [t.ada]).expect(200); // reassigned within 10 minutes
    expect(mailsTo('ada@team3.dev')).toHaveLength(1);
    expect(await Notification.countDocuments({ recipient: t.ada._id, type: 'assignment' })).toBe(2);
    expect(counterValue('notifications.email_skipped')).toBe(1);
    expect(counterValue('notifications.email_skipped.cooldown')).toBe(1);
    const skippedLog = logs.records.find((r) => r.event === 'notifications.email_skipped');
    expect(skippedLog).toMatchObject({ type: 'assignment', recipientId: String(t.ada._id), reason: 'cooldown' });
    expectNoAddress(logs.text(), 'ada@team3.dev');
  });

  test('assignment and mention have separate cooldowns; another card or person is separate too', async () => {
    const t = await board();
    await assign(t, 'TND-1', [t.ada]).expect(200);
    await mention(t, 'TND-1', 'Over to you @Ada').expect(200);
    await assign(t, 'TND-2', [t.ada, t.bea]).expect(200);
    expect(mailsTo('ada@team3.dev')).toHaveLength(3);
    expect(mailsTo('bea@team3.dev')).toHaveLength(1);
    await mention(t, 'TND-1', 'Again @Ada').expect(200);
    expect(mailsTo('ada@team3.dev')).toHaveLength(3);
    expect(await Notification.countDocuments({ recipient: t.ada._id, type: 'mention' })).toBe(2);
  });

  test('30 an hour per recipient, across cards and both types; others unaffected', async () => {
    const t = await board();
    await notificationEmailHourly.take(String(t.ada._id), 28); // 28 already sent this hour
    await assign(t, 'TND-1', [t.ada, t.bea]).expect(200); // 29th
    await mention(t, 'TND-2', '@Ada and @Bea, please look').expect(200); // 30th
    await assign(t, 'TND-3', [t.ada, t.bea]).expect(200); // 31st: skipped
    expect(mailsTo('ada@team3.dev')).toHaveLength(2);
    expect(mailsTo('bea@team3.dev')).toHaveLength(3);
    expect(counterValue('notifications.email_skipped.hourly')).toBe(1);
    expect(await inbox(t, 'ada')).toBe(3); // every notification saved
    // The skipped one did not use up TND-3's cooldown: within the cap it would go.
    notificationEmailHourly.reset();
    await assign(t, 'TND-3', []).expect(200);
    await assign(t, 'TND-3', [t.ada]).expect(200);
    expect(mailsTo('ada@team3.dev')).toHaveLength(3);
  });

  test('in Redis: an email refused by the hourly cap gives its card slot back to Redis', async () => {
    const redis = await useRedis();
    const t = await board();
    await notificationEmailHourly.take(String(t.ada._id), 30); // the hour is used up, in Redis
    await assign(t, 'TND-1', [t.ada]).expect(200);
    expect(mailsTo('ada@team3.dev')).toHaveLength(0);
    const cardKey = `syncspace:test:quota:notification-email-card:${t.ada._id}:${t.cards[0]._id}:assignment`;
    expect(redis.value(cardKey)).toBe(0); // taken, then given back where it was taken
    expect(counterValue('notifications.email_skipped.hourly')).toBe(1);
  });

  test('in Redis: counts are shared by every instance', async () => {
    const redis = await useRedis();
    const t = await board();
    await assign(t, 'TND-1', [t.ada]).expect(200);
    expect(mailsTo('ada@team3.dev')).toHaveLength(1);
    const keys = [...redis.data.keys()].filter((k) => k.includes(':quota:notification-email'));
    expect(keys.sort()).toEqual([
      `syncspace:test:quota:notification-email-card:${t.ada._id}:${t.cards[0]._id}:assignment`,
      `syncspace:test:quota:notification-email-recipient:${t.ada._id}`,
    ].sort());
    // Another instance: its own quota objects, the same Redis.
    const other = createQuota({ name: 'notification-email-card', limit: 1, windowMs: 600_000, redis: { status: () => 'connected', ready: () => true, command: (...args) => redis.sendCommand(args) } });
    expect((await other.take(`${t.ada._id}:${t.cards[0]._id}:assignment`)).allowed).toBe(false);
    expect((await other.take(`${t.ada._id}:${t.cards[1]._id}:assignment`)).allowed).toBe(true);
  });

  test('Redis failing: edits and comments go through, and the caps count in memory', async () => {
    const redis = await useRedis();
    const t = await board();
    redis.failing = () => true;
    await assign(t, 'TND-1', [t.ada]).expect(200);
    await assign(t, 'TND-1', []).expect(200);
    await assign(t, 'TND-1', [t.ada]).expect(200);
    await mention(t, 'TND-2', 'Hi @Ada').expect(200);
    expect(mailsTo('ada@team3.dev')).toHaveLength(2);
    expect(counterValue('rate_limit.memory_fallback')).toBeGreaterThan(0);
    expect(logs.text()).not.toContain(HIDDEN);
  });

  test('the same notifications handled twice, or twice at once, are emailed once', async () => {
    const t = await board();
    await assign(t, 'TND-1', [t.ada]).expect(200);
    const notes = await Notification.find({ recipient: t.ada._id });
    outbox.length = 0;
    await emailNotifications(notes);
    await Promise.all([emailNotifications(notes), emailNotifications(notes)]);
    await tick();
    expect(outbox).toEqual([]);
    // A fresh notification (another card) at the same moment as itself: once.
    const [note] = await Notification.create([{ recipient: t.ada._id, type: 'assignment', actor: t.owner._id, board: t.board._id, card: t.cards[3]._id, text: 'assigned you' }]);
    await Card.updateOne({ _id: t.cards[3]._id }, { $set: { assignees: [t.ada._id] } });
    await Promise.all([emailNotifications([note]), emailNotifications([note]), emailNotifications([note])]);
    await tick();
    expect(outbox).toHaveLength(1);
  });

  test('due-date reminder emails are not capped', async () => {
    const t = await board();
    await Card.updateOne({ _id: t.cards[0]._id }, { $set: { assignees: [t.ada._id], dueDate: '2026-12-31' } });
    await User.updateOne({ _id: t.ada._id }, { $set: { 'notificationPreferences.due.email': true } }); // off by default
    await notificationEmailHourly.take(String(t.ada._id), 30); // the hour is used up
    const due = await Notification.create({ recipient: t.ada._id, type: 'due', actor: null, board: t.board._id, card: t.cards[0]._id, text: 'is due tomorrow' });
    await emailNotifications([due]);
    await emailNotifications([due]);
    await tick();
    expect(mailsTo('ada@team3.dev')).toHaveLength(2); // as before: each handover emails
    expect(counterValue('notifications.email_skipped')).toBe(0);
  });
});
