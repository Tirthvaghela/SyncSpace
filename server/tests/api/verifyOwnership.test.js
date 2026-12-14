// Proving the address sets the password (security review, Phase 1). Someone can sign up with
// another person's address and a password of their own; the account stays unverified. When the
// owner opens the verification link, or resets the password, the password becomes theirs: the
// one typed at sign-up never survives the proof. (src/services/auth/authService.js: verifyEmail,
// resetPassword.)
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { PasswordResetToken, RefreshTokenSession, User, VerificationToken } from '../../src/models/index.js';
import { ACCOUNT_EMAIL_LIMITS, accountEmailQuotas, authBackgroundSettled } from '../../src/services/auth/authService.js';
import { hashPassword, verifyPassword } from '../../src/services/auth/passwords.js';
import { revokeAllSessions, startSession } from '../../src/services/auth/sessions.js';
import { outbox } from '../../src/services/email/emailService.js';
import { createToken, hashToken } from '../../src/utils/tokenHash.js';
import { useTestDatabase } from '../setup/database.js';

process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
const ORIGIN = 'http://localhost:5173';
const EMAIL = 'owner@team3.dev';
const STRANGERS = 'strangers-password-1'; // typed at sign-up by someone who doesn't own the address
const OWNERS = 'owners-own-password-2'; // chosen by whoever opens the link
const EXPIRED = { success: false, message: 'This link has expired.' };
const WEAK = 'Use 10 to 256 characters, with a number or symbol.';
// Each password check is Argon2id (64 MiB, 3 passes); see auth.test.js.
const SLOW_MS = 20_000;

afterEach(() => authBackgroundSettled());
useTestDatabase();

beforeEach(async () => {
  outbox.length = 0;
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  for (const quota of Object.values(accountEmailQuotas)) quota.reset();
});

const post = (path, body) => request(app).post(`/api/auth${path}`).set('Origin', ORIGIN).send(body);
const cookieOf = (response) => response.headers['set-cookie']?.find((c) => c.startsWith('syncspace_refresh='));
const refreshWith = (cookie) => request(app).post('/api/auth/refresh').set('Origin', ORIGIN).set('Cookie', cookie.split(';')[0]);
const login = (password) => post('/login', { email: EMAIL, password });

async function links(subject, pattern) {
  await authBackgroundSettled();
  return outbox.filter((e) => e.subject === subject).map((e) => pattern.exec(e.text)[1]);
}
const verifyLinks = () => links('Verify your SyncSpace email', /\/verify\?token=([\w-]+)/);
const resetLinks = () => links('Reset your SyncSpace password', /\/reset\/([\w-]+)/);

// The stranger's sign-up: an unverified account holding the stranger's password.
async function strangerSignsUp() {
  await post('/signup', { name: 'Not The Owner', email: EMAIL, password: STRANGERS }).expect(201);
  const [link] = await verifyLinks();
  return { link, user: await User.findOne({ email: EMAIL }) };
}
// A sign-in that exists before the proof (none can through the API for an unverified account;
// this checks that the proof would end it anyway).
async function earlierSignIn(user) {
  const { token, session } = await startSession(user);
  return { cookie: `syncspace_refresh=${token}`, family: session.family };
}
const isRevoked = async (family) => (await RefreshTokenSession.findOne({ family })).revokedAt !== null;

describe('POST /api/auth/verify { token, password }', () => {
  test('sign up with password A, verify with B: only B works', async () => {
    const { link } = await strangerSignsUp();
    const verified = await post('/verify', { token: link, password: OWNERS });
    expect(verified.status).toBe(200);
    expect(verified.body.data).toEqual({ accessToken: expect.any(String), user: expect.objectContaining({ email: EMAIL }) });
    expect(cookieOf(verified)).toBeDefined();

    const account = await User.findOne({ email: EMAIL }).select('+passwordHash');
    expect(account.verified).toBe(true);
    expect(await verifyPassword(account.passwordHash, OWNERS)).toBe(true);
    expect(await verifyPassword(account.passwordHash, STRANGERS)).toBe(false);
  }, SLOW_MS);

  test('password A can no longer log in after verification; B can', async () => {
    const { link } = await strangerSignsUp();
    await post('/verify', { token: link, password: OWNERS }).expect(200);
    const stranger = await login(STRANGERS);
    expect(stranger.status).toBe(401);
    expect(cookieOf(stranger)).toBeUndefined();
    expect((await login(OWNERS)).status).toBe(200);
  }, SLOW_MS);

  test.each([
    ['missing', undefined, WEAK],
    ['too short', 'short-1', WEAK],
    ['letters only', 'onlyletterslong', WEAK],
    ['not a string', { $ne: null }, 'Check the form and try again.'],
  ])('a %s password is refused before the link is spent, and verifies nothing', async (_, password, message) => {
    const { link, user } = await strangerSignsUp();
    const refused = await post('/verify', { token: link, password });
    expect(refused.status).toBe(400);
    expect(refused.body.message).toBe(message);
    expect(cookieOf(refused)).toBeUndefined();
    expect(await VerificationToken.countDocuments({ user: user._id })).toBe(1); // still unspent
    expect((await User.findById(user._id)).verified).toBe(false);
    await post('/verify', { token: link, password: OWNERS }).expect(200); // and still works
  }, SLOW_MS);

  test("an old link for an already verified account changes nothing and answers 410", async () => {
    const { link } = await strangerSignsUp();
    await post('/verify', { token: link, password: OWNERS }).expect(200);
    // A verification link that outlived the verification (verifying removes them, so it is made here).
    const user = await User.findOne({ email: EMAIL });
    const old = createToken();
    await VerificationToken.create({ user: user._id, tokenHash: hashToken(old), expiresAt: new Date(Date.now() + 3_600_000) });
    const { cookie, family } = await earlierSignIn(user);

    const response = await post('/verify', { token: old, password: STRANGERS });
    expect(response.status).toBe(410);
    expect(response.body).toEqual(EXPIRED);
    expect(cookieOf(response)).toBeUndefined();
    expect((await login(OWNERS)).status).toBe(200); // the password was not overwritten
    expect((await login(STRANGERS)).status).toBe(401);
    expect(await isRevoked(family)).toBe(false); // nor any sign-in ended
    expect((await refreshWith(cookie)).status).toBe(200);
    expect(await VerificationToken.countDocuments({ user: user._id })).toBe(0); // and the link is gone
  }, SLOW_MS);

  test('an unknown link and a verified account\'s old link get the same answer', async () => {
    const { link } = await strangerSignsUp();
    await post('/verify', { token: link, password: OWNERS }).expect(200);
    const user = await User.findOne({ email: EMAIL });
    const old = createToken();
    await VerificationToken.create({ user: user._id, tokenHash: hashToken(old), expiresAt: new Date(Date.now() + 3_600_000) });
    const forVerified = await post('/verify', { token: old, password: OWNERS });
    const unknown = await post('/verify', { token: createToken(), password: OWNERS });
    const used = await post('/verify', { token: link, password: OWNERS });
    for (const response of [forVerified, unknown, used]) {
      expect(response.status).toBe(410);
      expect(response.body).toEqual(EXPIRED);
    }
  }, SLOW_MS);

  test('two requests with the same link at once: exactly one succeeds', async () => {
    const { link, user } = await strangerSignsUp();
    const responses = await Promise.all([
      post('/verify', { token: link, password: OWNERS }),
      post('/verify', { token: link, password: 'someone-elses-pass-3' }),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 410]);
    expect(responses.filter(cookieOf)).toHaveLength(1);
    expect(await RefreshTokenSession.countDocuments({ user: user._id, revokedAt: null })).toBe(1);
    const winner = responses.find((r) => r.status === 200) === responses[0] ? OWNERS : 'someone-elses-pass-3';
    expect((await login(winner)).status).toBe(200);
  }, SLOW_MS);

  test('two different links at once: exactly one succeeds, and its password is the one kept', async () => {
    const { user } = await strangerSignsUp();
    await post('/verify/resend', { email: EMAIL }).expect(200);
    const [first, second] = await verifyLinks();
    expect(first).not.toBe(second);
    const responses = await Promise.all([
      post('/verify', { token: first, password: OWNERS }),
      post('/verify', { token: second, password: 'second-link-pass-4' }),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 410]);
    expect(await RefreshTokenSession.countDocuments({ user: user._id, revokedAt: null })).toBe(1);
    const kept = responses[0].status === 200 ? OWNERS : 'second-link-pass-4';
    const lost = kept === OWNERS ? 'second-link-pass-4' : OWNERS;
    expect((await login(kept)).status).toBe(200);
    expect((await login(lost)).status).toBe(401);
    expect((await login(STRANGERS)).status).toBe(401);
  }, SLOW_MS);

  test('ends every verification and reset link of the account', async () => {
    const { link, user } = await strangerSignsUp();
    await post('/verify/resend', { email: EMAIL }).expect(200);
    await post('/forgot', { email: EMAIL }).expect(200); // the stranger can ask; the link goes to the owner
    await post('/forgot', { email: EMAIL }).expect(200);
    const verify = await verifyLinks();
    const reset = await resetLinks();
    expect(verify).toHaveLength(2);
    expect(reset).toHaveLength(2);

    await post('/verify', { token: link, password: OWNERS }).expect(200);
    expect(await VerificationToken.countDocuments({ user: user._id })).toBe(0);
    expect(await PasswordResetToken.countDocuments({ user: user._id })).toBe(0);
    expect((await post('/verify', { token: verify[1], password: STRANGERS })).status).toBe(410);
    for (const token of reset) expect((await post('/reset', { token, password: STRANGERS })).status).toBe(410);
    expect((await login(OWNERS)).status).toBe(200);
  }, SLOW_MS);

  test('ends existing sign-ins before starting the new one', async () => {
    const { link, user } = await strangerSignsUp();
    const earlier = await earlierSignIn(user);
    const verified = await post('/verify', { token: link, password: OWNERS }).expect(200);

    expect(await isRevoked(earlier.family)).toBe(true);
    expect((await refreshWith(earlier.cookie)).status).toBe(401);
    expect((await refreshWith(cookieOf(verified))).status).toBe(200); // the new one was not caught by it
    expect(await RefreshTokenSession.countDocuments({ user: user._id, revokedAt: null })).toBe(1);
  }, SLOW_MS);

  test('a reset that verified the account first wins: the verification link then gets 410 and no session', async () => {
    const { link, user } = await strangerSignsUp();
    await post('/forgot', { email: EMAIL }).expect(200);
    const [reset] = await resetLinks();
    await post('/reset', { token: reset, password: OWNERS }).expect(200);

    const late = await post('/verify', { token: link, password: STRANGERS });
    expect(late.status).toBe(410);
    expect(cookieOf(late)).toBeUndefined();
    expect(await RefreshTokenSession.countDocuments({ user: user._id })).toBe(0);
    expect((await login(OWNERS)).status).toBe(200);
  }, SLOW_MS);
});

test('a reset that finishes between verifying and the new sign-in ends that sign-in too', async () => {
  const { link, user } = await strangerSignsUp();
  // Runs a whole reset (new password, every sign-in ended) just before verify's sign-in is created:
  // the moment after verify ended the earlier sign-ins, when the reset's own clean-up can't see it.
  const create = RefreshTokenSession.create;
  RefreshTokenSession.create = async function createAfterReset(...args) {
    RefreshTokenSession.create = create;
    await User.updateOne({ _id: user._id }, { $set: { passwordHash: await hashPassword('reset-in-between-7') } });
    await revokeAllSessions(user._id);
    return create.apply(this, args);
  };
  try {
    const response = await post('/verify', { token: link, password: OWNERS });
    expect(response.status).toBe(410);
    expect(response.body).toEqual(EXPIRED);
    expect(cookieOf(response)).toBeUndefined();
  } finally {
    RefreshTokenSession.create = create;
  }
  expect(await RefreshTokenSession.countDocuments({ user: user._id })).toBe(1); // it was created,
  expect(await RefreshTokenSession.countDocuments({ user: user._id, revokedAt: null })).toBe(0); // and ended
  expect((await login('reset-in-between-7')).status).toBe(200);
  expect((await login(OWNERS)).status).toBe(401);
}, SLOW_MS);

describe('POST /api/auth/reset establishes ownership', () => {
  test('marks an unverified account verified, with the new password only', async () => {
    const { user } = await strangerSignsUp();
    await post('/forgot', { email: EMAIL }).expect(200);
    const [reset] = await resetLinks();
    const response = await post('/reset', { token: reset, password: OWNERS });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, message: 'Password updated. Log in with your new password.', data: null });
    expect(cookieOf(response)).toBeUndefined(); // reset never signs in
    expect((await User.findById(user._id)).verified).toBe(true);
    expect((await login(OWNERS)).status).toBe(200);
    expect((await login(STRANGERS)).status).toBe(401);
  }, SLOW_MS);

  test('ends verification links and existing sign-ins', async () => {
    const { link, user } = await strangerSignsUp();
    const earlier = await earlierSignIn(user);
    await post('/forgot', { email: EMAIL }).expect(200);
    const [reset] = await resetLinks();
    await post('/reset', { token: reset, password: OWNERS }).expect(200);

    expect(await VerificationToken.countDocuments({ user: user._id })).toBe(0);
    expect(await PasswordResetToken.countDocuments({ user: user._id })).toBe(0);
    expect((await post('/verify', { token: link, password: STRANGERS })).status).toBe(410);
    expect(await isRevoked(earlier.family)).toBe(true);
    expect((await refreshWith(earlier.cookie)).status).toBe(401);
  }, SLOW_MS);

  test('a verified account resets as before and stays verified', async () => {
    const { link, user } = await strangerSignsUp();
    const verified = await post('/verify', { token: link, password: OWNERS }).expect(200);
    await post('/forgot', { email: EMAIL }).expect(200);
    const [reset] = await resetLinks();
    await post('/reset', { token: reset, password: 'after-reset-pass-5' }).expect(200);

    expect((await User.findById(user._id)).verified).toBe(true);
    expect((await refreshWith(cookieOf(verified))).status).toBe(401);
    expect((await login(OWNERS)).status).toBe(401);
    expect((await login('after-reset-pass-5')).status).toBe(200);
    expect((await post('/reset', { token: reset, password: 'again-pass-6' })).status).toBe(410); // still single-use
  }, SLOW_MS);

  test('an expired reset link still verifies nothing and changes nothing', async () => {
    const { user } = await strangerSignsUp();
    await post('/forgot', { email: EMAIL }).expect(200);
    const [reset] = await resetLinks();
    await PasswordResetToken.updateMany({}, { expiresAt: new Date(Date.now() - 1000) });
    expect((await post('/reset', { token: reset, password: OWNERS })).status).toBe(410);
    expect((await User.findById(user._id)).verified).toBe(false);
  }, SLOW_MS);
});

describe('what stays the same', () => {
  test('sign-up, forgot and resend answer the same for an unverified, a verified and an unknown address', async () => {
    const { link } = await strangerSignsUp();
    const unverified = {
      forgot: await post('/forgot', { email: EMAIL }),
      resend: await post('/verify/resend', { email: EMAIL }),
    };
    const unknown = {
      forgot: await post('/forgot', { email: 'nobody@team3.dev' }),
      resend: await post('/verify/resend', { email: 'nobody@team3.dev' }),
      signup: await post('/signup', { name: 'Someone', email: 'fresh@team3.dev', password: STRANGERS }),
    };
    await post('/verify', { token: link, password: OWNERS }).expect(200);
    await Promise.all(rateLimitStores.map((store) => store.resetAll())); // 5 email requests per IP per 15 minutes
    const verified = {
      forgot: await post('/forgot', { email: EMAIL }),
      resend: await post('/verify/resend', { email: EMAIL }),
      signup: await post('/signup', { name: 'Someone', email: EMAIL, password: STRANGERS }),
    };
    for (const key of ['forgot', 'resend']) {
      expect(unverified[key].status).toBe(unknown[key].status);
      expect(unverified[key].body).toEqual(unknown[key].body);
      expect(verified[key].status).toBe(unknown[key].status);
      expect(verified[key].body).toEqual(unknown[key].body);
    }
    expect(verified.signup.status).toBe(unknown.signup.status);
    expect(verified.signup.body).toEqual({ ...unknown.signup.body, data: { email: EMAIL } });
  }, SLOW_MS);

  test('the per-account email quotas are unchanged', () => {
    expect(ACCOUNT_EMAIL_LIMITS).toEqual({ reset: 3, verification: 3, notice: 1 });
  });

  test('verify still shares the per-IP link limit: 20 in 15 minutes, then 429, shared with reset', async () => {
    const statuses = [];
    for (let i = 0; i < 21; i += 1) statuses.push((await post('/verify', { token: createToken(), password: OWNERS })).status);
    expect(statuses.slice(0, 20).every((s) => s === 410)).toBe(true);
    expect(statuses[20]).toBe(429);
    const reset = await post('/reset', { token: createToken(), password: OWNERS }); // the same limiter
    expect(reset.status).toBe(429);
  });
});
