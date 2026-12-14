import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { LoginAttempt, PasswordResetToken, RefreshTokenSession, User } from '../../src/models/index.js';
import { authBackgroundSettled } from '../../src/services/auth/authService.js';
import { outbox } from '../../src/services/email/emailService.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';

// Settings, personal (Phase 4): PATCH /api/auth/me, POST /api/auth/password and the sign-in list
// (GET and DELETE /api/auth/sessions). Every target is the signed-in person, from their token; the
// request never names a user or a sign-in family. Also the sign-up fix: a first word longer than the
// model's 40-character firstName is refused with a message instead of failing with a 500.
const PASSWORD = 'correct-horse-battery-9';
const ORIGIN = 'http://localhost:5173';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
// Sign-up makes the account after answering (authService.js): wait before the database is cleared.
afterEach(() => authBackgroundSettled());
useTestDatabase();
// Every password check is Argon2id with 64 MiB on purpose (src/services/auth/passwords.js).
jest.setTimeout(60_000);

let passwordHash;
let n = 0;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  outbox.length = 0;
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

const person = (first = 'Mimansa') => {
  n += 1;
  return User.create({ name: `${first} Patle`, firstName: first, initials: `${first[0]}P`, email: `${first.toLowerCase()}${n}@team3.dev`, passwordHash, color: 'var(--user-1)', verified: true });
};
const cookieOf = (response) => response.headers['set-cookie']?.find((c) => c.startsWith('syncspace_refresh='))?.split(';')[0];
// One sign-in: its access token and refresh cookie.
async function signIn(user, password = PASSWORD) {
  const response = await request(app).post('/api/auth/login').set('Origin', ORIGIN).send({ email: user.email, password }).expect(200);
  return { token: response.body.data.accessToken, cookie: cookieOf(response) };
}
const as = (session) => ({
  me: () => request(app).get('/api/auth/me').set('Authorization', `Bearer ${session.token}`),
  patchMe: (body) => request(app).patch('/api/auth/me').set('Authorization', `Bearer ${session.token}`).send(body),
  password: (body) => request(app).post('/api/auth/password').set('Authorization', `Bearer ${session.token}`).send(body),
  sessions: () => request(app).get('/api/auth/sessions').set('Authorization', `Bearer ${session.token}`),
  end: (id) => request(app).delete(`/api/auth/sessions/${id}`).set('Authorization', `Bearer ${session.token}`),
  endOthers: () => request(app).delete('/api/auth/sessions').set('Authorization', `Bearer ${session.token}`),
});
const refresh = (session) => request(app).post('/api/auth/refresh').set('Origin', ORIGIN).set('Cookie', session.cookie);
const fail = (message) => ({ success: false, message });

describe('PATCH /api/auth/me', () => {
  test('changes only the signed-in person\'s name, keeping firstName and initials in step', async () => {
    const [me, other] = [await person('Mimansa'), await person('Priyanka')];
    const session = await signIn(me);
    const response = await as(session).patchMe({ name: '  Mimansa   Narendra Patle ' }).expect(200);
    expect(response.body).toEqual({
      success: true,
      message: 'Profile updated',
      data: { id: String(me._id), name: 'Mimansa Narendra Patle', firstName: 'Mimansa', initials: 'MP', email: me.email, color: 'var(--user-1)' },
    });
    expect(JSON.stringify(response.body)).not.toMatch(/passwordHash|\$argon2/);
    expect((await as(session).me().expect(200)).body.data.name).toBe('Mimansa Narendra Patle');
    expect(await User.findById(other._id, { name: 1, firstName: 1, initials: 1, _id: 0 }).lean()).toEqual({ name: 'Priyanka Patle', firstName: 'Priyanka', initials: 'PP' });
  });

  test('never takes the target from the body: other fields are refused', async () => {
    const [me, other] = [await person('Mimansa'), await person('Priyanka')];
    const session = await signIn(me);
    for (const body of [{ name: 'X Y', userId: String(other._id) }, { name: 'X Y', email: 'new@team3.dev' }, { name: 'X Y', passwordHash: 'x' }]) {
      expect((await as(session).patchMe(body).expect(400)).body).toEqual(fail('Check the form and try again.'));
    }
    expect((await User.findById(other._id)).name).toBe('Priyanka Patle');
    expect((await User.findById(me._id)).name).toBe('Mimansa Patle');
  });

  test('refuses empty, too long and wrongly typed names, and long first words, with a message (never a 500)', async () => {
    const session = await signIn(await person());
    const cases = [
      [{ name: '   ' }, 'Enter your name, up to 80 characters.'],
      [{}, 'Enter your name, up to 80 characters.'],
      [{ name: `A ${'b'.repeat(79)}` }, 'Enter your name, up to 80 characters.'],
      [{ name: 'a'.repeat(41) }, 'Use up to 40 characters for the first word of your name.'],
      [{ name: `${'a'.repeat(45)} Patle` }, 'Use up to 40 characters for the first word of your name.'],
      [{ name: { $ne: '' } }, 'Check the form and try again.'],
    ];
    for (const [body, message] of cases) expect((await as(session).patchMe(body).expect(400)).body).toEqual(fail(message));
    // Exactly 40 is the model's limit, and allowed.
    expect((await as(session).patchMe({ name: 'a'.repeat(40) }).expect(200)).body.data.firstName).toBe('a'.repeat(40));
  });

  test('needs a sign-in', async () => {
    expect((await request(app).patch('/api/auth/me').send({ name: 'X Y' })).status).toBe(401);
  });
});

describe('POST /api/auth/signup: the first-word rule', () => {
  test('a single word of 41 to 80 characters is a 400 with a message, not a 500, and creates nothing', async () => {
    for (const name of ['a'.repeat(41), 'b'.repeat(80)]) {
      const response = await request(app).post('/api/auth/signup').set('Origin', ORIGIN).send({ name, email: `${name.length}@team3.dev`, password: PASSWORD });
      expect(response.status).toBe(400);
      expect(response.body).toEqual(fail('Use up to 40 characters for the first word of your name.'));
    }
    expect(await User.countDocuments()).toBe(0);
    expect(outbox).toEqual([]);
  });

  test('40 characters is still accepted', async () => {
    await request(app).post('/api/auth/signup').set('Origin', ORIGIN).send({ name: 'c'.repeat(40), email: 'forty@team3.dev', password: PASSWORD }).expect(201);
    await authBackgroundSettled(); // the account is made after the answer
    expect((await User.findOne({ email: 'forty@team3.dev' })).firstName).toBe('c'.repeat(40));
  });
});

describe('POST /api/auth/password', () => {
  test('with the current password: other sign-ins end (access and refresh), this one stays, reset links stop working', async () => {
    const me = await person();
    const [here, phone, laptop] = [await signIn(me), await signIn(me), await signIn(me)];
    await PasswordResetToken.create({ user: me._id, tokenHash: 'a'.repeat(64), expiresAt: new Date(Date.now() + 60_000) });

    const response = await as(here).password({ currentPassword: PASSWORD, newPassword: 'brand-new-password-2' }).expect(200);
    expect(response.body).toEqual({ success: true, message: 'Password changed. Your other sessions were signed out.', data: { endedSessions: 2 } });

    for (const other of [phone, laptop]) {
      expect((await as(other).me()).status).toBe(401);
      expect((await refresh(other)).status).toBe(401);
    }
    await as(here).me().expect(200);
    const refreshed = await refresh(here).expect(200);
    await as({ token: refreshed.body.data.accessToken }).me().expect(200);
    expect(await PasswordResetToken.countDocuments({ user: me._id })).toBe(0);
    // The new password signs in; the old one does not.
    expect((await request(app).post('/api/auth/login').send({ email: me.email, password: PASSWORD })).status).toBe(401);
    await signIn(me, 'brand-new-password-2');
  });

  test('a wrong current password is refused and counted; five lock the account, for logging in too', async () => {
    const me = await person();
    const session = await signIn(me);
    for (let i = 1; i <= 4; i += 1) {
      expect((await as(session).password({ currentPassword: `wrong-password-${i}`, newPassword: 'brand-new-password-2' }).expect(400)).body).toEqual(fail('Your current password is wrong.'));
    }
    expect((await LoginAttempt.findOne({ email: me.email })).failures).toBe(4);
    const fifth = await as(session).password({ currentPassword: 'wrong-password-5', newPassword: 'brand-new-password-2' }).expect(429);
    expect(fifth.body).toMatchObject({ success: false, message: 'Too many attempts. Try again later.', data: { retryAfter: 900 } });
    // Locked now, even with the right password, here and at the login form.
    expect((await as(session).password({ currentPassword: PASSWORD, newPassword: 'brand-new-password-2' })).status).toBe(429);
    expect((await request(app).post('/api/auth/login').send({ email: me.email, password: PASSWORD })).status).toBe(429);
    // Nothing changed: the old password is still the one stored.
    await LoginAttempt.deleteMany({});
    await signIn(me);
  });

  test('a correct attempt clears earlier failures', async () => {
    const me = await person();
    const session = await signIn(me);
    await as(session).password({ currentPassword: 'wrong-password-1', newPassword: 'brand-new-password-2' }).expect(400);
    await as(session).password({ currentPassword: PASSWORD, newPassword: 'brand-new-password-2' }).expect(200);
    expect(await LoginAttempt.countDocuments({ email: me.email })).toBe(0);
  });

  test('checks the new password first (the sign-up rules), without counting an attempt', async () => {
    const me = await person();
    const session = await signIn(me);
    const rule = fail('Use 10 to 256 characters, with a number or symbol.');
    for (const newPassword of ['short-1', 'onlyletterslongenough', 'x'.repeat(257) + '1', undefined]) {
      expect((await as(session).password({ currentPassword: 'wrong-or-right', newPassword }).expect(400)).body).toEqual(rule);
    }
    expect(await LoginAttempt.countDocuments()).toBe(0);
    expect((await as(session).password({ currentPassword: PASSWORD, newPassword: PASSWORD }).expect(400)).body).toEqual(fail('Choose a password different from your current one.'));
    expect((await as(session).password({ newPassword: 'brand-new-password-2' }).expect(400)).body).toEqual(fail('Enter your current password.'));
    expect((await as(session).password({ currentPassword: PASSWORD, newPassword: 'brand-new-password-2', userId: 'x' }).expect(400)).body).toEqual(fail('Check the form and try again.'));
  });

  test('needs a sign-in, and a revoked sign-in cannot use it', async () => {
    expect((await request(app).post('/api/auth/password').send({ currentPassword: PASSWORD, newPassword: 'brand-new-password-2' })).status).toBe(401);
    const me = await person();
    const [a, b] = [await signIn(me), await signIn(me)];
    await as(a).endOthers().expect(200);
    expect((await as(b).password({ currentPassword: PASSWORD, newPassword: 'brand-new-password-2' })).status).toBe(401);
  });
});

describe('GET and DELETE /api/auth/sessions', () => {
  test('lists only the person\'s own sign-ins, this one first, with opaque ids and times only', async () => {
    const [me, other] = [await person('Mimansa'), await person('Priyanka')];
    const here = await signIn(me);
    await signIn(me);
    await signIn(other);
    const { sessions } = (await as(here).sessions().expect(200)).body.data;
    expect(sessions).toHaveLength(2);
    expect(sessions[0].current).toBe(true);
    expect(sessions[1].current).toBe(false);
    for (const s of sessions) {
      expect(Object.keys(s).sort()).toEqual(['current', 'id', 'lastActiveAt', 'signedInAt']);
      expect(s.id).toMatch(/^[a-f0-9]{64}$/);
      expect(new Date(s.signedInAt).toISOString()).toBe(s.signedInAt);
    }
    // No family (the access tokens' sid) and nothing about the other person is in the answer.
    const families = (await RefreshTokenSession.find({}, { family: 1 })).map((t) => t.family);
    const text = JSON.stringify(sessions);
    for (const family of families) expect(text).not.toContain(family);
  });

  test('a refresh moves "last active" but keeps the sign-in time and the id', async () => {
    const me = await person();
    const [here, phone] = [await signIn(me), await signIn(me)];
    const before = (await as(here).sessions()).body.data.sessions.find((s) => !s.current);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    await refresh(phone).expect(200);
    const after = (await as(here).sessions()).body.data.sessions.find((s) => !s.current);
    expect(after.id).toBe(before.id);
    expect(after.signedInAt).toBe(before.signedInAt);
    expect(after.lastActiveAt > before.lastActiveAt).toBe(true);
  });

  test('sign-ins from before the sign-in time was recorded fall back to their oldest token', async () => {
    const me = await person();
    const here = await signIn(me);
    const firstToken = await RefreshTokenSession.findOne({ user: me._id });
    await RefreshTokenSession.updateMany({}, { $set: { signedInAt: null } });
    const [listed] = (await as(here).sessions()).body.data.sessions;
    expect(listed.signedInAt).toBe(firstToken.createdAt.toISOString());
  });

  test('ends one other sign-in; never this one, and never someone else\'s', async () => {
    const [me, other] = [await person('Mimansa'), await person('Priyanka')];
    const [here, phone] = [await signIn(me), await signIn(me)];
    const theirs = await signIn(other);
    const [current, mine] = (await as(here).sessions()).body.data.sessions;
    const [theirsListed] = (await as(theirs).sessions()).body.data.sessions;

    expect((await as(here).end(current.id).expect(409)).body).toEqual(fail("This is the session you're using. Log out to end it."));
    // Someone else's id is simply not one of mine.
    expect((await as(here).end(theirsListed.id).expect(404)).body).toEqual(fail('This session has already ended.'));
    await as(theirs).me().expect(200);
    for (const bad of ['f'.repeat(64), 'not-an-id', '1'.repeat(65)]) expect((await as(here).end(bad)).status).toBe(404);

    await as(here).end(mine.id).expect(200);
    expect((await as(phone).me()).status).toBe(401);
    expect((await refresh(phone)).status).toBe(401);
    await as(here).me().expect(200);
    expect((await as(here).end(mine.id)).status).toBe(404); // already ended
  });

  test('"sign out other sessions" ends every other sign-in and keeps this one', async () => {
    const [me, other] = [await person('Mimansa'), await person('Priyanka')];
    const [here, a, b] = [await signIn(me), await signIn(me), await signIn(me)];
    const theirs = await signIn(other);
    expect((await as(here).endOthers().expect(200)).body.data).toEqual({ endedSessions: 2 });
    for (const s of [a, b]) {
      expect((await as(s).me()).status).toBe(401);
      expect((await refresh(s)).status).toBe(401);
    }
    await as(here).me().expect(200);
    await refresh(here).expect(200);
    await as(theirs).me().expect(200);
    expect((await as(here).endOthers().expect(200)).body.data).toEqual({ endedSessions: 0 });
  });

  test('needs a sign-in', async () => {
    expect((await request(app).get('/api/auth/sessions')).status).toBe(401);
    expect((await request(app).delete('/api/auth/sessions')).status).toBe(401);
    expect((await request(app).delete(`/api/auth/sessions/${'a'.repeat(64)}`)).status).toBe(401);
  });
});
