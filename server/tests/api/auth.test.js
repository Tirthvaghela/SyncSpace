import { jest } from '@jest/globals';
import argon2 from 'argon2';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import app from '../../src/app.js';
import { readAuthConfig } from '../../src/config/auth.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { LoginAttempt, PasswordResetToken, RefreshTokenSession, User, VerificationToken } from '../../src/models/index.js';
import { accountEmailQuotas, authBackgroundSettled } from '../../src/services/auth/authService.js';
import { outbox } from '../../src/services/email/emailService.js';
import { hashToken } from '../../src/utils/tokenHash.js';
import { useTestDatabase } from '../setup/database.js';
import { captureLogs } from '../../src/utils/logger.js';

const SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
const PASSWORD = 'correct-horse-battery-9';
const ORIGIN = 'http://localhost:5173';

process.env.JWT_ACCESS_SECRET = SECRET;
// Sign-up, resend and forgot finish their work after answering (authService.js): wait for it
// before the database is cleared (declared first, so it runs before useTestDatabase's clean-up).
afterEach(() => authBackgroundSettled());
useTestDatabase();

// Tests that make many password checks in a row. Each check is Argon2id with 64 MiB and 3
// passes (src/services/auth/passwords.js), on purpose, and unknown emails are checked against
// a decoy hash, so these take 0.5 to 1.5 s alone but can pass Jest's default 5 s when other
// suites compete for memory and CPU. Only the time limit changes; what they check does not.
const ARGON2_HEAVY_MS = 20_000;
const heavyTest = (name, fn) => test(name, fn, ARGON2_HEAVY_MS);

beforeEach(async () => {
  outbox.length = 0;
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  for (const quota of Object.values(accountEmailQuotas)) quota.reset();
});

const api = () => request(app);
const post = (path, body) => api().post(`/api/auth${path}`).set('Origin', ORIGIN).send(body);
const cookieOf = (response) => response.headers['set-cookie']?.find((c) => c.startsWith('syncspace_refresh='));
const tokenOf = (cookie) => cookie.split(';')[0].split('=')[1];
const withCookie = (path, cookie) => api().post(`/api/auth${path}`).set('Origin', ORIGIN).set('Cookie', cookie.split(';')[0]);
// Emails are sent without waiting, so give the in-memory transport a moment.
const tick = () => new Promise((resolve) => { setImmediate(resolve); });
async function linkFrom(subject, pattern) {
  await authBackgroundSettled(); // the email is sent after the answer
  await tick();
  const email = outbox.find((e) => e.subject === subject);
  return email && pattern.exec(email.text)?.[1];
}

async function signupAndVerify(overrides = {}) {
  const body = { name: 'Mimansa Narendra Patle', email: 'mimansa@team3.dev', password: PASSWORD, ...overrides };
  await post('/signup', body).expect(201);
  const token = await linkFrom('Verify your SyncSpace email', /\/verify\?token=([\w-]+)/);
  const verified = await post('/verify', { token, password: PASSWORD }).expect(200);
  return { ...verified.body.data, cookie: cookieOf(verified), email: body.email };
}

describe('POST /api/auth/signup', () => {
  test('creates an unverified user with a hashed password and emails a verification link', async () => {
    const response = await post('/signup', { name: ' Mimansa  Narendra Patle ', email: ' Mimansa@Team3.DEV ', password: PASSWORD });
    expect(response.status).toBe(201);
    expect(response.body).toEqual({ success: true, message: 'Check your email to finish signing up.', data: { email: 'mimansa@team3.dev' } });
    expect(cookieOf(response)).toBeUndefined();

    await authBackgroundSettled(); // the account is made after the answer
    const user = await User.findOne({ email: 'mimansa@team3.dev' }).select('+passwordHash');
    expect(user).toMatchObject({ name: 'Mimansa Narendra Patle', firstName: 'Mimansa', initials: 'MP', verified: false });
    expect(user.color).toMatch(/^var\(--user-[1-8]\)$/);
    expect(user.passwordHash).toMatch(/^\$argon2id\$/);
    expect(user.passwordHash).not.toContain(PASSWORD);

    const token = await linkFrom('Verify your SyncSpace email', /\/verify\?token=([\w-]+)/);
    expect(token).toMatch(/^[\w-]{43}$/);
    const stored = await VerificationToken.findOne({ user: user._id }).select('+tokenHash');
    expect(stored.tokenHash).toBe(hashToken(token)); // only the hash is kept
    expect(JSON.stringify(response.body)).not.toContain(token);
  });

  test('a taken email gets the same answer, no second account, and an email to its owner', async () => {
    const first = await post('/signup', { name: 'Mimansa', email: 'mimansa@team3.dev', password: PASSWORD });
    await authBackgroundSettled();
    const second = await post('/signup', { name: 'Someone Else', email: 'MIMANSA@team3.dev', password: 'other-password-1' });
    expect(second.status).toBe(first.status);
    expect(second.body).toEqual(first.body);
    await authBackgroundSettled();
    expect(await User.countDocuments()).toBe(1);
    expect(outbox.map((e) => e.subject)).toContain('You already have a SyncSpace account');
  });

  test.each([
    [{ email: 'a@b.co', password: PASSWORD }, 'Enter your name'],
    [{ name: 'A', email: 'not-an-email', password: PASSWORD }, 'Use a full address'],
    [{ name: 'A', email: 'a@b.co', password: 'short-1' }, 'Use 10 to 256 characters'],
    [{ name: 'A', email: 'a@b.co', password: 'onlyletterslong' }, 'Use 10 to 256 characters'],
    [{ name: 'A', email: 'a@b.co', password: `${'x'.repeat(256)}1` }, 'Use 10 to 256 characters'],
    [{ name: 'A', email: { $gt: '' }, password: PASSWORD }, 'Check the form'],
    [{ name: 'x'.repeat(81), email: 'a@b.co', password: PASSWORD }, 'Enter your name'],
  ])('refuses %p', async (body, message) => {
    const response = await post('/signup', body);
    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.message).toContain(message);
    expect(await User.countDocuments()).toBe(0);
  });
});

describe('POST /api/auth/verify', () => {
  test('verifies, signs the person in, and the link then stops working', async () => {
    await post('/signup', { name: 'Mimansa Patle', email: 'mimansa@team3.dev', password: PASSWORD }).expect(201);
    const token = await linkFrom('Verify your SyncSpace email', /\/verify\?token=([\w-]+)/);

    const response = await post('/verify', { token, password: PASSWORD });
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      accessToken: expect.any(String),
      user: { id: expect.stringMatching(/^[a-f0-9]{24}$/), name: 'Mimansa Patle', firstName: 'Mimansa', initials: 'MP', email: 'mimansa@team3.dev', color: expect.stringMatching(/^var/) },
    });
    expect(cookieOf(response)).toBeDefined();
    expect((await User.findOne({ email: 'mimansa@team3.dev' })).verified).toBe(true);

    const again = await post('/verify', { token, password: PASSWORD });
    expect(again.status).toBe(410);
    expect(again.body).toEqual({ success: false, message: 'This link has expired.' });
  });

  test('refuses an expired link', async () => {
    await post('/signup', { name: 'Mimansa', email: 'mimansa@team3.dev', password: PASSWORD });
    const token = await linkFrom('Verify your SyncSpace email', /\/verify\?token=([\w-]+)/);
    await VerificationToken.updateMany({}, { expiresAt: new Date(Date.now() - 1000) });
    expect((await post('/verify', { token, password: PASSWORD })).status).toBe(410);
    expect((await User.findOne()).verified).toBe(false);
  });

  test.each([undefined, '', 'short', 'x'.repeat(43), { $ne: null }])('refuses the token %p', async (token) => {
    expect((await post('/verify', { token, password: PASSWORD })).status).toBe(410);
  });

  test('an earlier link still works after a resend, and verifying ends every verification link', async () => {
    await post('/signup', { name: 'Mimansa', email: 'mimansa@team3.dev', password: PASSWORD });
    const first = await linkFrom('Verify your SyncSpace email', /\/verify\?token=([\w-]+)/);
    outbox.length = 0;
    expect((await post('/verify/resend', { email: 'mimansa@team3.dev' })).status).toBe(200);
    const second = await linkFrom('Verify your SyncSpace email', /\/verify\?token=([\w-]+)/);
    expect(second).not.toBe(first);
    expect((await post('/verify', { token: first, password: PASSWORD })).status).toBe(200); // the earlier email still works
    expect((await post('/verify', { token: second, password: PASSWORD })).status).toBe(410); // and verifying ended the other
    expect(await VerificationToken.countDocuments()).toBe(0);
  });

  test('resend answers the same whether or not the account exists', async () => {
    const unknown = await post('/verify/resend', { email: 'nobody@team3.dev' });
    await signupAndVerify();
    const verified = await post('/verify/resend', { email: 'mimansa@team3.dev' });
    expect(unknown.status).toBe(200);
    expect(verified.body).toEqual(unknown.body);
  });
});

describe('POST /api/auth/login', () => {
  test('signs in with an access token and an HttpOnly refresh cookie', async () => {
    await signupAndVerify();
    const response = await post('/login', { email: ' MIMANSA@team3.dev ', password: PASSWORD });
    expect(response.status).toBe(200);
    expect(Object.keys(response.body.data)).toEqual(['accessToken', 'user']);
    const cookie = cookieOf(response);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\/api\/auth/);
    expect(cookie).not.toMatch(/Secure/); // http://localhost in development
    expect(JSON.stringify(response.body)).not.toContain(tokenOf(cookie)); // never in JSON

    const claims = jwt.verify(response.body.data.accessToken, SECRET, { algorithms: ['HS256'], issuer: 'syncspace-api', audience: 'syncspace-web' });
    expect(claims.sub).toBe(response.body.data.user.id);
    expect(claims.exp - claims.iat).toBe(15 * 60);
    const session = await RefreshTokenSession.findOne({ family: claims.sid }).select('+tokenHash');
    expect(session.tokenHash).toBe(hashToken(tokenOf(cookie)));
  });

  test('gives the same answer for a wrong password and an unknown email', async () => {
    await signupAndVerify();
    const wrong = await post('/login', { email: 'mimansa@team3.dev', password: 'wrong-password-1' });
    const unknown = await post('/login', { email: 'nobody@team3.dev', password: 'wrong-password-1' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual({ success: false, message: "Email and password don't match." });
    expect(unknown.body).toEqual(wrong.body);
  });

  test('refuses an unverified account in the shape the frontend expects, only with the right password', async () => {
    await post('/signup', { name: 'Mimansa', email: 'mimansa@team3.dev', password: PASSWORD });
    await authBackgroundSettled();
    const right = await post('/login', { email: 'mimansa@team3.dev', password: PASSWORD });
    expect(right.status).toBe(403);
    expect(right.body).toEqual({ success: false, message: 'Verify your email before logging in.', data: { unverified: true } });
    expect(cookieOf(right)).toBeUndefined();
    expect((await post('/login', { email: 'mimansa@team3.dev', password: 'wrong-password-1' })).status).toBe(401);
  });

  heavyTest('locks the account after 5 failures and reports how long', async () => {
    await signupAndVerify();
    const tries = [];
    for (let i = 0; i < 5; i += 1) tries.push((await post('/login', { email: 'mimansa@team3.dev', password: 'wrong-password-1' })).status);
    expect(tries).toEqual([401, 401, 401, 401, 429]);
    const locked = await post('/login', { email: 'mimansa@team3.dev', password: PASSWORD });
    expect(locked.status).toBe(429);
    expect(locked.body).toEqual({ success: false, message: 'Too many attempts. Try again later.', data: { retryAfter: expect.any(Number) } });
    expect(locked.body.data.retryAfter).toBeGreaterThan(890);
    expect(locked.body.data.retryAfter).toBeLessThanOrEqual(900);

    await LoginAttempt.updateMany({}, { lockedUntil: new Date(Date.now() - 1000) });
    expect((await post('/login', { email: 'mimansa@team3.dev', password: PASSWORD })).status).toBe(200);
    expect(await LoginAttempt.countDocuments()).toBe(0); // a success starts over
  });

  heavyTest('locks an unknown email the same way, so the lock does not reveal accounts', async () => {
    const statuses = [];
    for (let i = 0; i < 5; i += 1) statuses.push((await post('/login', { email: 'nobody@team3.dev', password: 'wrong-password-1' })).status);
    expect(statuses).toEqual([401, 401, 401, 401, 429]);
  });

  test.each([[{}], [{ email: 'a@b.co' }], [{ email: ['a@b.co'], password: 'x' }], [{ email: 'a@b.co', password: { $ne: '' } }]])('refuses malformed input %p', async (body) => {
    const response = await post('/login', body);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ success: false, message: 'Enter your email and password.' });
  });

  test('refuses a body that is not JSON', async () => {
    const response = await api().post('/api/auth/login').set('Content-Type', 'application/json').send('{"email":');
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ success: false, message: 'Request body is not valid JSON' });
  });
});

describe('POST /api/auth/refresh', () => {
  test('rotates the refresh token every time and returns a new access token', async () => {
    const { cookie } = await signupAndVerify();
    const first = await withCookie('/refresh', cookie);
    expect(first.status).toBe(200);
    expect(Object.keys(first.body.data)).toEqual(['accessToken', 'user']);
    const next = cookieOf(first);
    expect(tokenOf(next)).not.toBe(tokenOf(cookie));
    expect(JSON.stringify(first.body)).not.toContain(tokenOf(next));
    expect((await withCookie('/refresh', next)).status).toBe(200);
    const old = await RefreshTokenSession.findOne({ tokenHash: hashToken(tokenOf(cookie)) });
    expect(old.replacedBy).not.toBeNull();
    expect(old.revokedAt).not.toBeNull();
  });

  test('treats a used token as stolen and ends the whole sign-in', async () => {
    const { cookie, accessToken } = await signupAndVerify();
    const rotated = cookieOf(await withCookie('/refresh', cookie));
    await RefreshTokenSession.updateMany({ replacedBy: { $ne: null } }, { revokedAt: new Date(Date.now() - 60_000) }); // past the grace period

    const reuse = await withCookie('/refresh', cookie);
    expect(reuse.status).toBe(401);
    expect(cookieOf(reuse)).toMatch(/syncspace_refresh=;/); // cleared
    expect((await withCookie('/refresh', rotated)).status).toBe(401); // the thief's copy is dead too
    expect(await RefreshTokenSession.countDocuments({ revokedAt: null })).toBe(0);
    expect((await api().get('/api/auth/me').set('Authorization', `Bearer ${accessToken}`)).status).toBe(401);
  });

  test('accepts a used token within 10 seconds, as two tabs refreshing together', async () => {
    const { cookie } = await signupAndVerify();
    const [a, b] = await Promise.all([withCookie('/refresh', cookie), withCookie('/refresh', cookie)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect((await withCookie('/refresh', cookieOf(b))).status).toBe(200);
  });

  test.each([['no cookie', null], ['an unknown token', 'syncspace_refresh=abc'], ['an empty token', 'syncspace_refresh=']])('refuses %s and clears the cookie', async (name, cookie) => {
    const call = api().post('/api/auth/refresh').set('Origin', ORIGIN);
    const response = await (cookie ? call.set('Cookie', cookie) : call);
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ success: false, message: 'Your session has ended. Log in again.' });
    expect(cookieOf(response)).toMatch(/Expires=Thu, 01 Jan 1970/);
  });

  test('refuses an expired session', async () => {
    const { cookie } = await signupAndVerify();
    await RefreshTokenSession.updateMany({}, { expiresAt: new Date(Date.now() - 1000) });
    expect((await withCookie('/refresh', cookie)).status).toBe(401);
  });

  test('refuses browser requests from another site', async () => {
    const { cookie } = await signupAndVerify();
    const response = await api().post('/api/auth/refresh').set('Origin', 'https://evil.example').set('Cookie', cookie.split(';')[0]);
    expect(response.status).toBe(403);
    expect((await withCookie('/refresh', cookie)).status).toBe(200); // and the token was not spent
  });
});

describe('POST /api/auth/logout', () => {
  test('ends the sign-in, clears the cookie, and the access token stops working', async () => {
    const { cookie, accessToken } = await signupAndVerify();
    const response = await withCookie('/logout', cookie);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, message: 'Logged out', data: null });
    expect(cookieOf(response)).toMatch(/syncspace_refresh=;.*Expires=Thu, 01 Jan 1970/);
    expect(cookieOf(response)).toMatch(/Path=\/api\/auth/);
    expect((await withCookie('/refresh', cookie)).status).toBe(401);
    expect((await api().get('/api/auth/me').set('Authorization', `Bearer ${accessToken}`)).status).toBe(401);
  });

  test('still clears the cookie when the token is missing or unknown', async () => {
    for (const call of [api().post('/api/auth/logout'), api().post('/api/auth/logout').set('Cookie', 'syncspace_refresh=nonsense')]) {
      const response = await call;
      expect(response.status).toBe(200);
      expect(cookieOf(response)).toMatch(/Expires=Thu, 01 Jan 1970/);
    }
  });

  test('ends only that sign-in', async () => {
    const { cookie } = await signupAndVerify();
    const other = cookieOf(await post('/login', { email: 'mimansa@team3.dev', password: PASSWORD }));
    await withCookie('/logout', cookie);
    expect((await withCookie('/refresh', other)).status).toBe(200);
  });
});

describe('GET /api/auth/me', () => {
  const me = (token) => api().get('/api/auth/me').set('Authorization', token);

  test('returns the safe profile for a valid token', async () => {
    const { accessToken, user } = await signupAndVerify();
    const response = await me(`Bearer ${accessToken}`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, message: 'OK', data: user });
    expect(JSON.stringify(response.body)).not.toMatch(/passwordHash|argon2|tokenHash/);
  });

  test.each([
    ['missing', () => null],
    ['not Bearer', ({ accessToken }) => `Basic ${accessToken}`],
    ['malformed', () => 'Bearer not.a.jwt'],
    ['expired', ({ claims }) => `Bearer ${jwt.sign({ sid: claims.sid }, SECRET, { subject: claims.sub, issuer: 'syncspace-api', audience: 'syncspace-web', expiresIn: -10 })}`],
    ['signed with another secret', ({ claims }) => `Bearer ${jwt.sign({ sid: claims.sid }, 'x'.repeat(40), { subject: claims.sub, issuer: 'syncspace-api', audience: 'syncspace-web', expiresIn: 60 })}`],
    ['for another audience', ({ claims }) => `Bearer ${jwt.sign({ sid: claims.sid }, SECRET, { subject: claims.sub, issuer: 'syncspace-api', audience: 'elsewhere', expiresIn: 60 })}`],
    ['unsigned (alg none)', ({ claims }) => `Bearer ${jwt.sign({ sid: claims.sid }, null, { algorithm: 'none', subject: claims.sub, issuer: 'syncspace-api', audience: 'syncspace-web', expiresIn: 60 })}`],
    ['for a deleted user', ({ claims }) => `Bearer ${jwt.sign({ sid: claims.sid }, SECRET, { subject: '0123456789abcdef01234567', issuer: 'syncspace-api', audience: 'syncspace-web', expiresIn: 60 })}`],
    ['for another person\'s sign-in', ({ claims, other }) => `Bearer ${jwt.sign({ sid: other.sid }, SECRET, { subject: claims.sub, issuer: 'syncspace-api', audience: 'syncspace-web', expiresIn: 60 })}`],
  ])('refuses a token that is %s', async (name, make) => {
    const signedIn = await signupAndVerify();
    const second = await signupAndVerify({ email: 'tirth@team3.dev', name: 'Tirth Vaghela' });
    const context = { ...signedIn, claims: jwt.decode(signedIn.accessToken), other: jwt.decode(second.accessToken) };
    const header = make(context);
    const response = await (header ? me(header) : api().get('/api/auth/me'));
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ success: false, message: 'Your session has ended. Log in again.' });
  });

  test('ignores any user id sent in the request', async () => {
    const mimansa = await signupAndVerify();
    const tirth = await signupAndVerify({ email: 'tirth@team3.dev', name: 'Tirth Vaghela' });
    const response = await api().get(`/api/auth/me?userId=${tirth.user.id}`).set('Authorization', `Bearer ${mimansa.accessToken}`).set('X-User-Id', tirth.user.id);
    expect(response.body.data.id).toBe(mimansa.user.id);
  });
});

describe('password reset', () => {
  async function resetToken(email = 'mimansa@team3.dev') {
    outbox.length = 0;
    await post('/forgot', { email }).expect(200);
    return linkFrom('Reset your SyncSpace password', /\/reset\/([\w-]+)/);
  }

  test('forgot gives the same answer whether or not the account exists', async () => {
    await signupAndVerify();
    outbox.length = 0;
    const known = await post('/forgot', { email: 'mimansa@team3.dev' });
    const unknown = await post('/forgot', { email: 'nobody@team3.dev' });
    expect(known.status).toBe(200);
    expect(unknown.body).toEqual(known.body);
    expect(known.body.data).toBeNull();
    await authBackgroundSettled();
    expect(outbox.map((e) => e.to)).toEqual(['mimansa@team3.dev']);
    expect(JSON.stringify(known.body)).not.toMatch(/token/i);
  });

  test('changes the password, ends every sign-in and its access tokens, and the link works once', async () => {
    const { cookie, accessToken } = await signupAndVerify();
    const token = await resetToken();
    expect(await PasswordResetToken.findOne().select('+tokenHash')).toMatchObject({ tokenHash: hashToken(token) });

    const response = await post('/reset', { token, password: 'brand-new-password-2' });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, message: 'Password updated. Log in with your new password.', data: null });

    expect((await withCookie('/refresh', cookie)).status).toBe(401);
    expect((await api().get('/api/auth/me').set('Authorization', `Bearer ${accessToken}`)).status).toBe(401);
    expect((await post('/login', { email: 'mimansa@team3.dev', password: PASSWORD })).status).toBe(401);
    expect((await post('/login', { email: 'mimansa@team3.dev', password: 'brand-new-password-2' })).status).toBe(200);

    const again = await post('/reset', { token, password: 'another-password-3' });
    expect(again.status).toBe(410);
    expect(again.body).toEqual({ success: false, message: 'This link has expired. Request a new one.' });
  });

  test('refuses an expired link', async () => {
    await signupAndVerify();
    const token = await resetToken();
    await PasswordResetToken.updateMany({}, { expiresAt: new Date(Date.now() - 1000) });
    expect((await post('/reset', { token, password: 'brand-new-password-2' })).status).toBe(410);
    expect((await post('/login', { email: 'mimansa@team3.dev', password: PASSWORD })).status).toBe(200);
  });

  test('checks the new password before spending the link', async () => {
    await signupAndVerify();
    const token = await resetToken();
    expect((await post('/reset', { token, password: 'short' })).status).toBe(400);
    expect((await post('/reset', { token, password: 'brand-new-password-2' })).status).toBe(200);
  });

  heavyTest('also clears a login lock', async () => {
    await signupAndVerify();
    for (let i = 0; i < 5; i += 1) await post('/login', { email: 'mimansa@team3.dev', password: 'wrong-password-1' });
    const token = await resetToken();
    await post('/reset', { token, password: 'brand-new-password-2' }).expect(200);
    expect((await post('/login', { email: 'mimansa@team3.dev', password: 'brand-new-password-2' })).status).toBe(200);
  });
});

describe('canonical paths and their aliases', () => {
  test.each([['/verify-email', '/verify'], ['/forgot-password', '/forgot'], ['/reset-password', '/reset']])('%s answers like %s', async (alias, canonical) => {
    const a = await post(alias, {});
    const b = await post(canonical, {});
    expect(a.status).toBe(b.status);
    expect(a.body).toEqual(b.body);
  });

  test('an alias does the real work, not just the validation', async () => {
    await post('/signup', { name: 'Mimansa', email: 'mimansa@team3.dev', password: PASSWORD });
    const token = await linkFrom('Verify your SyncSpace email', /\/verify\?token=([\w-]+)/);
    expect((await post('/verify-email', { token, password: PASSWORD })).status).toBe(200);
    expect((await post('/verify', { token, password: PASSWORD })).status).toBe(410); // the same single-use token
    outbox.length = 0;
    await post('/forgot-password', { email: 'mimansa@team3.dev' }).expect(200);
    const reset = await linkFrom('Reset your SyncSpace password', /\/reset\/([\w-]+)/);
    expect((await post('/reset-password', { token: reset, password: 'brand-new-password-2' })).status).toBe(200);
    expect((await post('/login', { email: 'mimansa@team3.dev', password: 'brand-new-password-2' })).status).toBe(200);
  });

  test('aliases share the canonical rate limit', async () => {
    const statuses = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await post('/forgot', { email: `a${i}@team3.dev` })).status);
    for (let i = 0; i < 3; i += 1) statuses.push((await post('/forgot-password', { email: `b${i}@team3.dev` })).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  });

  test('the resend alias that was not approved is gone', async () => {
    expect((await post('/verify-email/resend', { email: 'a@b.co' })).status).toBe(404);
  });
});

describe('signup when email cannot be delivered (production, Resend mocked)', () => {
  const resend = { NODE_ENV: 'production', RESEND_API_KEY: 're_test_key_not_real', EMAIL_FROM: 'SyncSpace <no-reply@syncspace.example>' };
  let fetch;
  let saved;
  let errors;

  beforeEach(() => {
    saved = Object.fromEntries(Object.keys(resend).map((key) => [key, process.env[key]]));
    Object.assign(process.env, resend);
    errors = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    Object.assign(process.env, saved);
    fetch?.mockRestore();
    errors.mockRestore();
  });
  const resendAnswers = (status, delayMs = 0) => {
    fetch?.mockRestore();
    fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await new Promise((resolve) => { setTimeout(resolve, delayMs); });
      return { ok: status < 300, status, json: async () => ({}) };
    });
  };
  const signupAs = (email) => post('/signup', { name: 'Mimansa Patle', email, password: PASSWORD });
  const existing = (email) => User.create({ name: 'Mimansa', firstName: 'Mimansa', initials: 'M', email, passwordHash: `$argon2id$${'x'.repeat(60)}`, color: 'var(--user-1)', verified: true });

  // Each test waits for the background work itself: this block's afterEach puts test mode back
  // before the file's own wait would run.
  test('a working provider sends one email and keeps the account', async () => {
    resendAnswers(200);
    const response = await signupAs('mimansa@team3.dev');
    expect(response.status).toBe(201);
    await authBackgroundSettled();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('https://api.resend.com/emails');
    expect(await User.countDocuments()).toBe(1);
    expect(outbox).toHaveLength(0);
  });

  // Approved change (H1): the account is kept; the person can ask for the link again.
  test('a provider error keeps the account; the email may have arrived, so its link and quota unit stay', async () => {
    resendAnswers(500);
    const response = await signupAs('mimansa@team3.dev');
    expect(response.status).toBe(201);
    expect(response.body).toEqual({ success: true, message: 'Check your email to finish signing up.', data: { email: 'mimansa@team3.dev' } });
    await authBackgroundSettled();
    const user = await User.findOne({ email: 'mimansa@team3.dev' });
    expect(user).not.toBeNull();
    expect(await VerificationToken.countDocuments()).toBe(1); // a 5xx is not a certain failure
    expect((await accountEmailQuotas.verification.take(String(user._id), 3)).allowed).toBe(false); // its unit was kept
  });

  test('a refusal keeps the account but removes its link and gives the unit back; resending works', async () => {
    resendAnswers(422);
    expect((await signupAs('mimansa@team3.dev')).status).toBe(201);
    await authBackgroundSettled();
    const user = await User.findOne({ email: 'mimansa@team3.dev' });
    expect(user).not.toBeNull();
    expect(await VerificationToken.countDocuments()).toBe(0);
    resendAnswers(200);
    expect((await post('/verify/resend', { email: 'mimansa@team3.dev' })).status).toBe(200);
    await authBackgroundSettled();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await VerificationToken.countDocuments()).toBe(1);
    // All three of the hour's verification emails remain for this account (the refused one was given back).
    expect((await accountEmailQuotas.verification.take(String(user._id), 2)).allowed).toBe(true);
  });

  test('missing configuration keeps the account the same way, without calling Resend', async () => {
    process.env.RESEND_API_KEY = '';
    resendAnswers(200);
    expect((await signupAs('mimansa@team3.dev')).status).toBe(201);
    await authBackgroundSettled();
    expect(fetch).not.toHaveBeenCalled();
    expect(await User.countDocuments()).toBe(1);
    expect(await VerificationToken.countDocuments()).toBe(0); // certainly not sent: no link left
  });

  // Nothing that depends on the account happens before the answer, on either path: the password is
  // hashed, the account looked up or made, and the email sent, afterwards. Checked by counting the
  // hashes and by timing against a slow provider, with the fastest of three alternating tries
  // per path (load only ever adds time).
  heavyTest('a taken email gets the same answers as a new one, and neither waits for the hash or the email', async () => {
    await existing('taken@team3.dev');
    resendAnswers(200, 1000); // a slow provider: neither answer may wait for it
    const hashes = jest.spyOn(argon2, 'hash'); // still calls the real function
    try {
      const timed = async (email) => {
        const started = Date.now();
        const response = await signupAs(email);
        return { status: response.status, body: response.body, ms: Date.now() - started };
      };
      const fresh = [];
      const taken = [];
      for (let i = 0; i < 3; i += 1) {
        fresh.push(await timed(`new${i}@team3.dev`));
        taken.push(await timed('taken@team3.dev'));
      }
      taken.forEach((t, i) => {
        expect(t.status).toBe(fresh[i].status);
        expect(t.body).toEqual({ ...fresh[i].body, data: { email: 'taken@team3.dev' } });
      });
      expect(Object.keys(taken[0].body.data)).toEqual(['email']); // nothing about the existing account
      for (const run of [...fresh, ...taken]) expect(run.ms).toBeLessThan(1000); // never waited for the email
      const fastest = (runs) => Math.min(...runs.map((r) => r.ms));
      expect(Math.abs(fastest(fresh) - fastest(taken))).toBeLessThan(250);
      await authBackgroundSettled();
      // The same work on both paths afterwards: one password hash per request.
      expect(hashes).toHaveBeenCalledTimes(6);
      // New addresses get the verification email; the taken one its notice, once an hour.
      const subjects = fetch.mock.calls.map(([, options]) => JSON.parse(options.body).subject);
      expect(subjects.filter((x) => x === 'Verify your SyncSpace email')).toHaveLength(3);
      expect(subjects.filter((x) => x === 'You already have a SyncSpace account')).toHaveLength(1);
    } finally {
      hashes.mockRestore();
    }

    resendAnswers(500);
    expect((await signupAs('taken@team3.dev')).status).toBe((await signupAs('another@team3.dev')).status); // failures match too
    await authBackgroundSettled();
  });

  test('forgot-password still answers at once, whether or not the email is sent', async () => {
    await existing('taken@team3.dev');
    resendAnswers(500, 400);
    const started = Date.now();
    const response = await post('/forgot', { email: 'taken@team3.dev' });
    expect(response.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(400);
    await authBackgroundSettled();
  });

  test('never logs the link or the API key when delivery fails', async () => {
    resendAnswers(500);
    await signupAs('mimansa@team3.dev');
    await authBackgroundSettled();
    const logged = errors.mock.calls.flat().join(' ');
    expect(logged).toContain('m***@team3.dev');
    expect(logged).not.toMatch(/token=|re_test_key_not_real|mimansa@/);
  });
});

describe('rate limits', () => {
  test('limit emails to 5 per 15 minutes per address', async () => {
    const statuses = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await post('/forgot', { email: `p${i}@team3.dev` })).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  });

  heavyTest('limit log-in attempts to 20 per 15 minutes per address, across accounts', async () => {
    let last;
    for (let i = 0; i < 21; i += 1) last = await post('/login', { email: `guess${i}@team3.dev`, password: 'wrong-password-1' });
    expect(last.status).toBe(429);
    expect(last.body).toEqual({ success: false, message: 'Too many requests. Please try again later.' });
  });

  heavyTest('limit sign-ups to 10 an hour per address', async () => {
    let last;
    for (let i = 0; i < 11; i += 1) last = await post('/signup', { name: 'A', email: `n${i}@team3.dev`, password: PASSWORD });
    expect(last.status).toBe(429);
  });
});

describe('configuration', () => {
  test('refuses a short or missing JWT secret', () => {
    expect(() => readAuthConfig({ JWT_ACCESS_SECRET: '' })).toThrow('at least 32 characters');
    expect(() => readAuthConfig({ JWT_ACCESS_SECRET: 'short' })).toThrow('at least 32 characters');
  });

  test('reads durations and refuses bad ones', () => {
    const config = readAuthConfig({ JWT_ACCESS_SECRET: SECRET, ACCESS_TOKEN_EXPIRES_IN: '5m', REFRESH_TOKEN_EXPIRES_IN: '2d' });
    expect(config.jwt.expiresInSeconds).toBe(300);
    expect(config.refreshTtlMs).toBe(2 * 86_400_000);
    expect(() => readAuthConfig({ JWT_ACCESS_SECRET: SECRET, ACCESS_TOKEN_EXPIRES_IN: '15 minutes' })).toThrow('ACCESS_TOKEN_EXPIRES_IN');
    expect(() => readAuthConfig({ JWT_ACCESS_SECRET: SECRET, ACCESS_TOKEN_EXPIRES_IN: '8d', REFRESH_TOKEN_EXPIRES_IN: '7d' })).toThrow('must not be longer');
  });

  test('uses a Secure, SameSite=None cookie in production', () => {
    expect(readAuthConfig({ JWT_ACCESS_SECRET: SECRET, NODE_ENV: 'production' }).cookie).toMatchObject({ secure: true, sameSite: 'none', httpOnly: true });
  });

  test('has no developer email route outside development', async () => {
    expect((await api().get('/api/dev/emails')).status).toBe(404);
  });

  test('never logs tokens or passwords while handling requests', async () => {
    const lines = [];
    const spies = ['log', 'warn', 'error', 'info'].map((level) => jest.spyOn(console, level).mockImplementation((...args) => lines.push(args.join(' '))));
    // Every structured log record too, at every level, the request log included.
    const capture = captureLogs({ onLine: (line) => { lines.push(line); } });
    try {
      const { cookie, accessToken } = await signupAndVerify();
      await post('/login', { email: 'mimansa@team3.dev', password: 'wrong-password-1' });
      await withCookie('/refresh', cookie);
      await withCookie('/logout', cookie);
      const all = lines.join('\n');
      expect(all).toContain('"route":"/api/auth/refresh"'); // the request log was captured
      for (const secret of [PASSWORD, tokenOf(cookie), accessToken, 'wrong-password-1']) expect(all).not.toContain(secret);
    } finally {
      capture.stop();
      spies.forEach((spy) => spy.mockRestore());
    }
  });
});
