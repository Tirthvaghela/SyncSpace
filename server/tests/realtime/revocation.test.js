import { jest } from '@jest/globals';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { revokeFamily } from '../../src/services/auth/sessions.js';
import { outbox } from '../../src/services/email/emailService.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';
import {
  CLIENT_URL, PASSWORD, SECRET, connected, pause, person, refused, startRealtimeServer, workspaceOf,
} from './helpers.js';

// Revoking a sign-in also ends its Socket.io connections at once, following the existing auth
// rules: logging out ends that sign-in (session family) only; a password reset ends every
// sign-in of the person. The client then fails to refresh and signs out.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

let passwordHash;
let rt;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  outbox.length = 0;
  rt = await startRealtimeServer();
});
afterEach(async () => {
  await rt.stop();
  jest.restoreAllMocks();
});

// A sign-in: its access token, refresh cookie and session family.
async function login(user) {
  const response = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);
  const cookie = response.headers['set-cookie'].find((c) => c.startsWith('syncspace_refresh=')).split(';')[0];
  const token = response.body.data.accessToken;
  return { token, cookie, family: jwt.decode(token).sid };
}
const ended = (client) => new Promise((resolve) => { client.once('disconnect', resolve); });
const stillConnected = async (client) => { await pause(400); return client.connected; };
const inRoom = async (room) => (await rt.realtime.io.in(room).fetchSockets()).length;

async function people() {
  const [mimansa, tirth] = await Promise.all([person('Mimansa', 3, passwordHash), person('Tirth', 1, passwordHash)]);
  await workspaceOf(tirth, 'team-3', [[mimansa, 'member']]);
  return { mimansa, tirth };
}

describe('logging out', () => {
  test('ends every tab of that sign-in at once, and nothing else', async () => {
    const { mimansa, tirth } = await people();
    const laptop = await login(mimansa);
    const phone = await login(mimansa); // another sign-in of the same person
    const someoneElse = await login(tirth);
    const tab1 = await connected(rt.connect({ token: laptop.token }));
    const tab2 = await connected(rt.connect({ token: laptop.token }));
    const phoneTab = await connected(rt.connect({ token: phone.token }));
    const otherTab = await connected(rt.connect({ token: someoneElse.token }));
    expect(laptop.family).not.toBe(phone.family);

    const gone = [ended(tab1), ended(tab2)];
    await request(app).post('/api/auth/logout').set('Origin', CLIENT_URL).set('Cookie', laptop.cookie).expect(200);
    expect(await Promise.all(gone)).toEqual(['io server disconnect', 'io server disconnect']);
    expect(await stillConnected(phoneTab)).toBe(true);
    expect(await stillConnected(otherTab)).toBe(true);
    expect(await inRoom(`session:${laptop.family}`)).toBe(0); // nothing left to clean up
    expect(await inRoom(`session:${phone.family}`)).toBe(1);
  });

  test('the ended sign-in cannot connect again', async () => {
    const { mimansa } = await people();
    const laptop = await login(mimansa);
    await connected(rt.connect({ token: laptop.token }));
    await request(app).post('/api/auth/logout').set('Origin', CLIENT_URL).set('Cookie', laptop.cookie).expect(200);
    expect((await refused(rt.connect({ token: laptop.token }))).message).toBe('Your session has ended. Log in again.');
  });
});

describe('resetting the password', () => {
  test('ends every sign-in of that person, on every tab, and nobody else', async () => {
    const { mimansa, tirth } = await people();
    const laptop = await login(mimansa);
    const phone = await login(mimansa);
    const someoneElse = await login(tirth);
    const tabs = [await connected(rt.connect({ token: laptop.token })), await connected(rt.connect({ token: laptop.token })), await connected(rt.connect({ token: phone.token }))];
    const otherTab = await connected(rt.connect({ token: someoneElse.token }));

    await request(app).post('/api/auth/forgot').send({ email: mimansa.email }).expect(200);
    await pause(100); // the email is sent in the background
    const link = outbox.find((m) => m.to === mimansa.email).text.match(/\/reset\/([\w-]+)/)[1];
    const gone = tabs.map(ended);
    await request(app).post('/api/auth/reset').send({ token: link, password: 'a-brand-new-password-7' }).expect(200);
    expect(await Promise.all(gone)).toEqual(['io server disconnect', 'io server disconnect', 'io server disconnect']);
    expect(await stillConnected(otherTab)).toBe(true);
    expect(await inRoom(`user:${mimansa._id}`)).toBe(0);
    expect(await inRoom(`user:${tirth._id}`)).toBe(1);
  });
});

describe('other revocations and failures', () => {
  test('revoking a sign-in for any reason (for example a reused refresh token) ends its sockets', async () => {
    const { mimansa } = await people();
    const laptop = await login(mimansa);
    const phone = await login(mimansa);
    const tab = await connected(rt.connect({ token: laptop.token }));
    const phoneTab = await connected(rt.connect({ token: phone.token }));
    const gone = ended(tab);
    await revokeFamily(laptop.family);
    expect(await gone).toBe('io server disconnect');
    expect(await stillConnected(phoneTab)).toBe(true);
  });

  test('a normal token refresh ends nothing', async () => {
    const { mimansa } = await people();
    const laptop = await login(mimansa);
    const tab = await connected(rt.connect({ token: laptop.token }));
    await request(app).post('/api/auth/refresh').set('Origin', CLIENT_URL).set('Cookie', laptop.cookie).expect(200);
    expect(await stillConnected(tab)).toBe(true);
  });

  test('a failure while ending connections never fails the logout', async () => {
    const { mimansa } = await people();
    const laptop = await login(mimansa);
    await connected(rt.connect({ token: laptop.token }));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(rt.realtime.io, 'in').mockImplementation(() => { throw new Error('adapter gone'); });
    await request(app).post('/api/auth/logout').set('Origin', CLIENT_URL).set('Cookie', laptop.cookie).expect(200);
    expect(console.error).toHaveBeenCalledWith('Could not end real-time connections: adapter gone');
  });

  test('without Socket.io attached, logging out works as before', async () => {
    const { mimansa } = await people();
    const laptop = await login(mimansa);
    await rt.realtime.close();
    await request(app).post('/api/auth/logout').set('Origin', CLIENT_URL).set('Cookie', laptop.cookie).expect(200);
  });
});
