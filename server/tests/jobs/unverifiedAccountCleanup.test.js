import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { startUnverifiedAccountCleanup, UNVERIFIED_CLEANUP_INTERVAL_MS } from '../../src/jobs/unverifiedAccountCleanup.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import {
  LoginAttempt, Membership, Notification, PasswordResetToken, RefreshTokenSession, User, VerificationToken, Workspace,
} from '../../src/models/index.js';
import { accountEmailQuotas, authBackgroundSettled } from '../../src/services/auth/authService.js';
import {
  removeStaleUnverifiedAccounts, UNVERIFIED_ACCOUNT_MAX_AGE_MS, UNVERIFIED_ACCOUNT_MIN_AGE_MS,
} from '../../src/services/auth/staleAccounts.js';
import { outbox } from '../../src/services/email/emailService.js';
import { captureLogs } from '../../src/utils/logger.js';
import { counterValue, metricsSnapshot, resetMetrics } from '../../src/utils/metrics.js';
import { createToken, hashToken } from '../../src/utils/tokenHash.js';
import { useTestDatabase } from '../setup/database.js';

// Old unverified accounts are removed (security review, Phase 3: src/services/auth/staleAccounts.js
// and src/jobs/unverifiedAccountCleanup.js): never verified ones; never before 7 days; from 7 days
// once no verification link works; from 30 days even if one does; never without a valid creation
// time. Ages and link times are set directly on the documents, relative to NOW, which is also the
// clean-up's "now".
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
afterEach(() => authBackgroundSettled());
useTestDatabase();

beforeEach(async () => {
  outbox.length = 0;
  resetMetrics();
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  for (const quota of Object.values(accountEmailQuotas)) quota.reset();
});

const NOW = new Date(); // the API's own links use the real clock, so "now" is today
const DAY = 24 * 60 * 60 * 1000;
const MIN = UNVERIFIED_ACCOUNT_MIN_AGE_MS;
const MAX = UNVERIFIED_ACCOUNT_MAX_AGE_MS;
const HASH = `$argon2id$v=19$m=65536,t=3,p=4$${'a'.repeat(22)}$${'b'.repeat(43)}`; // shaped like one; never checked here
const ORIGIN = 'http://localhost:5173';
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const at = (offsetMs) => new Date(NOW.getTime() + offsetMs);
const run = (now = NOW) => removeStaleUnverifiedAccounts({ now });
const none = { deleted: 0, retained: 0, waiting: 0, skipped: 0 };
const post = (path, body) => request(app).post(`/api/auth${path}`).set('Origin', ORIGIN).send(body);

let n = 0;
// An account created `ageMs` before NOW, whose newest link works until `linkUntil` (if given).
// Written past Mongoose, which would set createdAt to the real time.
async function account({ ageMs, verified = false, linkUntil }) {
  n += 1;
  const user = await User.create({ name: `Person ${n}`, firstName: 'Person', initials: 'P', email: `person${n}@team3.dev`, passwordHash: HASH, verified, color: 'var(--user-1)' });
  await User.collection.updateOne({ _id: user._id }, { $set: { createdAt: at(-ageMs), ...(linkUntil && { verificationLinkUntil: linkUntil }) } });
  return user;
}
const exists = async (user) => Boolean(await User.exists({ _id: user._id }));
async function authDataOf(user, expiresAt = at(DAY)) {
  await VerificationToken.create({ user: user._id, tokenHash: hashToken(createToken()), expiresAt });
  await PasswordResetToken.create({ user: user._id, tokenHash: hashToken(createToken()), expiresAt });
  await RefreshTokenSession.create({ user: user._id, family: createToken(), tokenHash: hashToken(createToken()), expiresAt });
  await Notification.create({ recipient: user._id, type: 'role', text: 'A note for them' });
}
const authCounts = async (user) => Promise.all([
  VerificationToken.countDocuments({ user: user._id }), PasswordResetToken.countDocuments({ user: user._id }),
  RefreshTokenSession.countDocuments({ user: user._id }), Notification.countDocuments({ recipient: user._id }),
]);
const linkIn = (to) => {
  const mail = outbox.filter((m) => m.to === to && m.subject === 'Verify your SyncSpace email').at(-1);
  return mail && /\/verify\?token=([\w-]+)/.exec(mail.text)[1];
};

describe('the age rules', () => {
  test('1. an unverified account younger than 7 days is kept', async () => {
    const young = await account({ ageMs: MIN - 60_000 });
    expect(await run()).toEqual(none);
    expect(await exists(young)).toBe(true);
  });

  test('2. exactly 7 days old with no working link counts as old; a millisecond younger does not', async () => {
    const boundary = await account({ ageMs: MIN });
    const justUnder = await account({ ageMs: MIN - 1 });
    expect(await run()).toEqual({ ...none, deleted: 1 });
    expect(await exists(boundary)).toBe(false);
    expect(await exists(justUnder)).toBe(true);
  });

  test('3. older than 7 days with a working verification link is kept', async () => {
    const recorded = await account({ ageMs: 10 * DAY, linkUntil: at(DAY) });
    const unrecorded = await account({ ageMs: 10 * DAY }); // a link made before accounts recorded them
    await VerificationToken.create({ user: unrecorded._id, tokenHash: hashToken(createToken()), expiresAt: at(DAY) });
    expect(await run()).toEqual({ ...none, waiting: 1 });
    expect(await exists(recorded)).toBe(true);
    expect(await exists(unrecorded)).toBe(true);
  });

  test('4. once the link has expired, the account can go (a link stops working at its expiry time)', async () => {
    const until = at(6 * 60 * 60 * 1000);
    const recorded = await account({ ageMs: 10 * DAY, linkUntil: until });
    const unrecorded = await account({ ageMs: 10 * DAY });
    await VerificationToken.create({ user: unrecorded._id, tokenHash: hashToken(createToken()), expiresAt: until });
    expect(await run(new Date(until.getTime() - 1))).toEqual({ ...none, waiting: 1 });
    expect(await run(until)).toEqual({ ...none, deleted: 2 });
    expect(await exists(recorded)).toBe(false);
    expect(await exists(unrecorded)).toBe(false);
  });

  test('6. at or beyond 30 days it goes even if a link still works; a day earlier it stays', async () => {
    const atMaximum = await account({ ageMs: MAX, linkUntil: at(DAY) });
    const beyond = await account({ ageMs: MAX + DAY });
    await VerificationToken.create({ user: beyond._id, tokenHash: hashToken(createToken()), expiresAt: at(DAY) });
    const before = await account({ ageMs: MAX - DAY, linkUntil: at(DAY) });
    expect(await run()).toEqual({ ...none, deleted: 2 });
    expect(await exists(atMaximum)).toBe(false);
    expect(await exists(beyond)).toBe(false);
    expect(await exists(before)).toBe(true);
    expect(await VerificationToken.countDocuments({ user: beyond._id })).toBe(0);
  });

  test('7. a verified account is always kept, however old, with or without a link', async () => {
    const plain = await account({ ageMs: 400 * DAY, verified: true });
    const expired = await account({ ageMs: 400 * DAY, verified: true, linkUntil: at(-300 * DAY) });
    await authDataOf(plain);
    expect(await run()).toEqual(none);
    expect(await exists(plain)).toBe(true);
    expect(await exists(expired)).toBe(true);
    expect(await authCounts(plain)).toEqual([1, 1, 1, 1]);
  });

  test('an account without a valid creation time is kept, however old it may be', async () => {
    const missing = await account({ ageMs: 60 * DAY });
    await User.collection.updateOne({ _id: missing._id }, { $unset: { createdAt: '' } });
    const text = await account({ ageMs: 60 * DAY });
    await User.collection.updateOne({ _id: text._id }, { $set: { createdAt: '2020-01-01T00:00:00.000Z' } }); // a string, not a date
    const nulled = await account({ ageMs: 60 * DAY });
    await User.collection.updateOne({ _id: nulled._id }, { $set: { createdAt: null } });
    expect(await run()).toEqual(none);
    for (const user of [missing, text, nulled]) expect(await exists(user)).toBe(true);
  });
});

describe('a new link, through the API', () => {
  test('5. asking for a new link protects an account that would otherwise go, and the link then works', async () => {
    const old = await account({ ageMs: 10 * DAY });
    await post('/verify/resend', { email: old.email }).expect(200);
    await authBackgroundSettled();
    const token = linkIn(old.email);
    expect(token).toBeDefined();
    const marked = await User.findById(old._id);
    const link = await VerificationToken.findOne({ user: old._id });
    expect(marked.verificationLinkUntil.getTime()).toBe(link.expiresAt.getTime()); // the account records the link's own expiry

    expect(await run(new Date())).toEqual(none);
    expect(await exists(old)).toBe(true);
    await post('/verify', { token, password: 'owners-own-password-2' }).expect(200);
  });

  test('a new sign-up records its first link too', async () => {
    await post('/signup', { name: 'New Person', email: 'new.person@team3.dev', password: 'strangers-password-1' }).expect(201);
    await authBackgroundSettled();
    const user = await User.findOne({ email: 'new.person@team3.dev' });
    const link = await VerificationToken.findOne({ user: user._id });
    expect(user.verificationLinkUntil.getTime()).toBe(link.expiresAt.getTime());
  });

  test('the recorded time only ever moves later', async () => {
    const old = await account({ ageMs: 10 * DAY, linkUntil: at(400 * DAY) });
    await post('/verify/resend', { email: old.email }).expect(200);
    await authBackgroundSettled();
    expect((await User.findById(old._id)).verificationLinkUntil.getTime()).toBe(at(400 * DAY).getTime());
  });
});

describe('races', () => {
  test('8. an account verified just before its delete runs is kept, with its links and sign-ins', async () => {
    const racing = await account({ ageMs: MAX + DAY }); // past the maximum, so its working links don't keep it
    await authDataOf(racing);
    const deleteOne = User.deleteOne;
    User.deleteOne = async function deleteAfterVerifying(...args) {
      User.deleteOne = deleteOne;
      await User.updateOne({ _id: racing._id, verified: false }, { $set: { verified: true } });
      return deleteOne.apply(this, args);
    };
    try {
      expect(await run()).toEqual({ ...none, retained: 1 });
    } finally {
      User.deleteOne = deleteOne;
    }
    expect(await User.findById(racing._id)).toMatchObject({ verified: true });
    expect(await authCounts(racing)).toEqual([1, 1, 1, 1]);
  });

  test('9a. a link made after the account was found eligible, but before the delete, keeps the account, and works', async () => {
    const old = await account({ ageMs: 10 * DAY });
    const deleteOne = User.deleteOne;
    User.deleteOne = async function deleteAfterNewLink(...args) {
      User.deleteOne = deleteOne;
      await post('/verify/resend', { email: old.email }).expect(200); // the owner asks again, at that moment
      await authBackgroundSettled();
      return deleteOne.apply(this, args);
    };
    let result;
    try {
      result = await run(new Date());
    } finally {
      User.deleteOne = deleteOne;
    }
    expect(result).toEqual({ ...none, retained: 1 });
    expect(await exists(old)).toBe(true);
    await post('/verify', { token: linkIn(old.email), password: 'owners-own-password-2' }).expect(200);
  });

  test('9b. a delete that lands while a resend is under way: no link is made and no email is sent', async () => {
    const old = await account({ ageMs: 10 * DAY });
    // The resend has found the account; the clean-up deletes it just before the resend records its link.
    const updateOne = User.updateOne;
    User.updateOne = async function updateAfterCleanup(filter, update, ...rest) {
      if (update?.$max?.verificationLinkUntil) {
        User.updateOne = updateOne;
        expect(await run(new Date())).toEqual({ ...none, deleted: 1 });
      }
      return updateOne.call(this, filter, update, ...rest);
    };
    try {
      await post('/verify/resend', { email: old.email }).expect(200);
      await authBackgroundSettled();
    } finally {
      User.updateOne = updateOne;
    }
    expect(await exists(old)).toBe(false);
    expect(await VerificationToken.countDocuments()).toBe(0);
    expect(linkIn(old.email)).toBeUndefined();
    expect(counterValue('auth.email_skipped.account-changed')).toBe(1);
    // and the unit was given back: the owner can still have three this hour, after signing up again
  });

  test('10. its links and sign-ins are removed only after the account itself was deleted', async () => {
    const old = await account({ ageMs: MAX + DAY });
    await authDataOf(old);
    let atDelete;
    const deleteOne = User.deleteOne;
    User.deleteOne = async function countThenDelete(...args) {
      User.deleteOne = deleteOne;
      atDelete = await authCounts(old);
      return deleteOne.apply(this, args);
    };
    try {
      expect(await run()).toEqual({ ...none, deleted: 1 });
    } finally {
      User.deleteOne = deleteOne;
    }
    expect(atDelete).toEqual([1, 1, 1, 1]); // all still there when the delete ran
    expect(await authCounts(old)).toEqual([0, 0, 0, 0]);
  });

  test('a verification link of a removed account answers like any expired link, and verifies nothing', async () => {
    const old = await account({ ageMs: MAX });
    const raw = createToken();
    await VerificationToken.create({ user: old._id, tokenHash: hashToken(raw), expiresAt: at(DAY) });
    await run();
    const response = await post('/verify', { token: raw, password: 'owners-own-password-2' });
    expect(response.status).toBe(410);
    expect(response.body).toEqual({ success: false, message: 'This link has expired.' });
    expect(await User.countDocuments()).toBe(0);
  });

  test('12. two runs at the same moment (two instances) remove each account once, and fail neither', async () => {
    for (let i = 0; i < 5; i += 1) await account({ ageMs: 8 * DAY });
    const [a, b] = await Promise.all([run(), run()]);
    expect(a.deleted + b.deleted).toBe(5);
    expect(a.deleted + a.retained).toBe(5);
    expect(b.deleted + b.retained).toBe(5);
    expect(await User.countDocuments()).toBe(0);
  });
});

describe('what is removed with an account, and what is not', () => {
  test("its links, sign-ins and notifications go with it; another account's stay", async () => {
    const old = await account({ ageMs: MAX + DAY });
    const other = await account({ ageMs: 8 * DAY, verified: true });
    await authDataOf(old);
    await authDataOf(other);
    await LoginAttempt.create({ email: old.email, count: 2, expiresAt: at(DAY) });
    expect(await run()).toEqual({ ...none, deleted: 1 });
    expect(await authCounts(old)).toEqual([0, 0, 0, 0]);
    expect(await authCounts(other)).toEqual([1, 1, 1, 1]);
    // Kept: failed log-ins are counted per address, not per account, and expire by themselves.
    expect(await LoginAttempt.countDocuments({ email: old.email })).toBe(1);
  });

  test('11. an old unverified account that shared workspace data names is kept, with that data', async () => {
    // Not reachable through the API (joining or creating a workspace needs a verified account),
    // only by changing data by hand: the account is kept rather than leaving the data orphaned.
    const owner = await account({ ageMs: MAX + DAY });
    const workspace = await Workspace.create({ name: 'Kept Team', slug: 'kept-team', badge: 'KT', owner: owner._id });
    await Membership.create({ user: owner._id, workspace: workspace._id, role: 'owner' });
    const plain = await account({ ageMs: 8 * DAY });
    const logs = captureLogs();
    try {
      expect(await run()).toEqual({ ...none, deleted: 1, skipped: 1 });
    } finally {
      logs.stop();
    }
    expect(await exists(owner)).toBe(true);
    expect(await exists(plain)).toBe(false);
    expect(await Workspace.countDocuments({ _id: workspace._id })).toBe(1);
    expect(await Membership.countDocuments({ user: owner._id })).toBe(1);
    expect(logs.records.find((r) => r.event === 'accounts.unverified_kept')).toMatchObject({ level: 'warn', userId: String(owner._id) });
    expect(logs.text()).not.toContain('@team3.dev');
  });

  test('14. running it twice is safe: the second run finds nothing', async () => {
    await account({ ageMs: 8 * DAY });
    await account({ ageMs: MAX + 1 });
    const young = await account({ ageMs: DAY });
    const waitingOne = await account({ ageMs: 9 * DAY, linkUntil: at(DAY) });
    expect(await run()).toEqual({ ...none, deleted: 2 });
    expect(await run()).toEqual(none);
    expect(await exists(young)).toBe(true);
    expect(await exists(waitingOne)).toBe(true);
  });

  // 150 accounts, each checked and deleted one by one (about 22 database operations each): about
  // 2 to 3 seconds alone, but more than Jest's 5-second default while three other test files run
  // their own databases beside it. A longer limit for this test only; the rest keep the default.
  test('more than one batch: every old account is handled in one run', async () => {
    await User.collection.insertMany(Array.from({ length: 150 }, (_, i) => ({
      name: `Bulk ${i}`, firstName: 'Bulk', initials: 'B', email: `bulk${i}@team3.dev`, passwordHash: HASH, verified: false, color: 'var(--user-1)',
      verificationLinkUntil: null, createdAt: at(-8 * DAY), updatedAt: NOW,
    })));
    expect(await run()).toEqual({ ...none, deleted: 150 });
  }, 20_000);
});

describe('the schedule', () => {
  test('runs hourly; 7 days at least, 30 days at most', () => {
    expect(UNVERIFIED_CLEANUP_INTERVAL_MS).toBe(60 * 60 * 1000);
    expect(MIN).toBe(7 * DAY);
    expect(MAX).toBe(30 * DAY);
  });

  test('starting never waits for a run: the first starts on a later turn of the event loop', async () => {
    const runFn = jest.fn(() => Promise.resolve(none));
    const job = startUnverifiedAccountCleanup({ intervalMs: 60_000, run: runFn, logger: { error() {} } });
    expect(runFn).not.toHaveBeenCalled();
    await pause(20);
    expect(runFn).toHaveBeenCalledTimes(1);
    await job.stop();
  });

  test('never overlaps itself: ticks during a run do nothing; stop() waits for the run', async () => {
    let release;
    let finished = false;
    const runFn = jest.fn(() => new Promise((resolve) => { release = () => { finished = true; resolve(none); }; }));
    const job = startUnverifiedAccountCleanup({ intervalMs: 10, run: runFn, logger: { error() {} } });
    await pause(80); // several ticks while the first run is still going
    expect(runFn).toHaveBeenCalledTimes(1);
    const stopping = job.stop();
    release();
    await stopping;
    expect(finished).toBe(true);
    const after = runFn.mock.calls.length;
    await pause(40);
    expect(runFn).toHaveBeenCalledTimes(after); // nothing after stop
  });

  test('13. a database error is logged and recorded, never thrown, and the next tick runs again', async () => {
    const logger = { error: jest.fn() };
    const find = User.find;
    User.find = () => { throw new Error('connection lost'); };
    let job;
    try {
      job = startUnverifiedAccountCleanup({ intervalMs: 20, logger });
      await pause(60);
    } finally {
      User.find = find;
    }
    expect(logger.error).toHaveBeenCalledWith('Unverified account cleanup failed: connection lost');
    const old = await account({ ageMs: MAX });
    await pause(60); // a later tick, with the database back
    await job.stop();
    expect(await exists(old)).toBe(false);
    const record = metricsSnapshot().jobs.unverifiedAccountCleanup;
    expect(record.failures).toBeGreaterThanOrEqual(1);
    expect(record.lastError).toMatchObject({ name: 'Error', message: 'connection lost' });
  });

  test('the default logger writes the failure without addresses or tokens', async () => {
    const logs = captureLogs();
    const job = startUnverifiedAccountCleanup({ intervalMs: 60_000, run: () => Promise.reject(new Error('boom for person1@team3.dev')) });
    await pause(20);
    await job.stop();
    logs.stop();
    expect(logs.records.find((r) => r.event === 'job.failed')).toMatchObject({ level: 'error', job: 'unverifiedAccountCleanup' });
    expect(logs.text()).not.toContain('person1@team3.dev'); // the logger scrubs addresses
  });
});
