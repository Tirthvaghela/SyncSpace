import { jest } from '@jest/globals';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { RefreshTokenSession } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { ACTIVITY_WRITE_INTERVAL_MS, IDLE_MESSAGE, IDLE_TIMEOUT_MS } from '../../src/services/auth/sessions.js';
import { useTestDatabase } from '../setup/database.js';
import { CLIENT_URL, PASSWORD, SECRET, connected, pause, person, refused, startRealtimeServer, workspaceOf } from '../realtime/helpers.js';

// A sign-in ends after 20 minutes without activity from the person (src/services/auth/sessions.js).
// Only POST /api/auth/activity, which the browser sends after real input, moves the time; nothing
// else does. Time is controlled by setting the sign-in's last activity directly in the test
// database ("as if N minutes ago"); every instance reads the same document.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

const MINUTE = 60_000;
const ENDED = { success: false, message: 'Your session has ended. Log in again.' };
let passwordHash;
let rt;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  rt = await startRealtimeServer();
});
afterEach(async () => { await rt.stop(); });

const api = (token) => ({
  get: (path) => request(app).get(`/api${path}`).set('Authorization', `Bearer ${token}`),
  post: (path, body) => request(app).post(`/api${path}`).set('Authorization', `Bearer ${token}`).send(body),
});
const cookieOf = (response) => response.headers['set-cookie']?.find((c) => c.startsWith('syncspace_refresh='))?.split(';')[0];
async function login(user) {
  const response = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);
  const token = response.body.data.accessToken;
  return { token, cookie: cookieOf(response), family: jwt.decode(token).sid };
}
const refresh = (cookie) => request(app).post('/api/auth/refresh').set('Origin', CLIENT_URL).set('Cookie', cookie);
// The person's last activity, as if it were `ms` ago, on every token of the sign-in.
const lastActive = (family, ms) => RefreshTokenSession.updateMany({ family }, { $set: { lastUserActivityAt: new Date(Date.now() - ms) } });
const head = (family) => RefreshTokenSession.findOne({ family, replacedBy: null }).sort({ createdAt: -1 });
const revoked = async (family) => (await RefreshTokenSession.countDocuments({ family, revokedAt: null })) === 0;
const ended = (client) => new Promise((resolve) => { client.once('disconnect', resolve); });

async function someone() {
  const mimansa = await person('Mimansa', 3, passwordHash);
  await workspaceOf(mimansa, 'team-3');
  return mimansa;
}

describe('the timeout', () => {
  test('is 20 minutes; signing in counts as activity', async () => {
    expect(IDLE_TIMEOUT_MS).toBe(20 * MINUTE);
    const session = await login(await someone());
    expect(Date.now() - (await head(session.family)).lastUserActivityAt.getTime()).toBeLessThan(5000);
  });

  test('1. after 20 minutes without activity, requests are refused, the sign-in is ended and refresh says why', async () => {
    const session = await login(await someone());
    await lastActive(session.family, 20 * MINUTE - 5000);
    await api(session.token).get('/auth/me').expect(200); // just under: still signed in
    await lastActive(session.family, 20 * MINUTE + 1000);
    const refusedNow = await api(session.token).get('/auth/me');
    expect(refusedNow.status).toBe(401);
    expect(refusedNow.body).toEqual(ENDED);
    expect(await revoked(session.family)).toBe(true); // ended at once, not left to expire
    const again = await refresh(session.cookie);
    expect(again.status).toBe(401);
    expect(cookieOf(again)).toBe('syncspace_refresh='); // cleared
  });

  test('6. an idle sign-in cannot be refreshed: 401 with the inactivity message, and it is ended', async () => {
    const session = await login(await someone());
    await lastActive(session.family, 21 * MINUTE);
    const response = await refresh(session.cookie);
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ success: false, message: IDLE_MESSAGE, data: { idle: true } });
    expect(IDLE_MESSAGE).toBe('You were logged out due to inactivity.');
    expect(cookieOf(response)).toBe('syncspace_refresh=');
    expect(await revoked(session.family)).toBe(true);
    expect((await refresh(session.cookie)).status).toBe(401); // and stays ended
  });

  test('7. an idle sign-in cannot use protected APIs, reads or writes', async () => {
    const session = await login(await someone());
    await lastActive(session.family, 25 * MINUTE);
    expect((await api(session.token).get('/boards')).status).toBe(401);
    expect((await api(session.token).post('/boards', { name: 'Late', template: 'sprint' })).status).toBe(401);
    expect((await api(session.token).post('/auth/activity')).status).toBe(401); // and activity can't revive it
  });

  test('a sign-in from before activity was recorded counts from its newest token', async () => {
    const session = await login(await someone());
    await RefreshTokenSession.collection.updateMany({ family: session.family }, { $unset: { lastUserActivityAt: '' }, $set: { createdAt: new Date(Date.now() - 21 * MINUTE) } });
    expect((await api(session.token).get('/auth/me')).status).toBe(401);
  });
});

describe('what counts as activity', () => {
  test('2. reported activity before the timeout keeps the sign-in going', async () => {
    const session = await login(await someone());
    await lastActive(session.family, 19 * MINUTE);
    await api(session.token).post('/auth/activity').expect(200);
    expect(Date.now() - (await head(session.family)).lastUserActivityAt.getTime()).toBeLessThan(5000);
    await api(session.token).get('/auth/me').expect(200);
    expect((await refresh(session.cookie)).status).toBe(200);
  });

  test('3. other requests (background polling) never move the time', async () => {
    const session = await login(await someone());
    await lastActive(session.family, 10 * MINUTE);
    const before = (await head(session.family)).lastUserActivityAt.getTime();
    for (let i = 0; i < 5; i += 1) {
      await api(session.token).get('/auth/me').expect(200);
      await api(session.token).get('/notifications').expect(200);
      await api(session.token).get('/boards').expect(200);
    }
    expect((await head(session.family)).lastUserActivityAt.getTime()).toBe(before);
    await lastActive(session.family, 20 * MINUTE + 1000);
    expect((await api(session.token).get('/notifications')).status).toBe(401);
  });

  test('4–5. refreshing the token (as a page reload does) keeps the time as it was', async () => {
    const session = await login(await someone());
    await lastActive(session.family, 15 * MINUTE);
    const before = (await head(session.family)).lastUserActivityAt.getTime();
    let cookie = session.cookie;
    for (let i = 0; i < 3; i += 1) {
      const reloaded = await refresh(cookie).expect(200);
      cookie = cookieOf(reloaded);
      await api(reloaded.body.data.accessToken).get('/auth/me').expect(200);
    }
    const now = await head(session.family);
    expect(now.lastUserActivityAt.getTime()).toBe(before); // carried to the new token unchanged
    expect(await RefreshTokenSession.countDocuments({ family: session.family })).toBe(4);
    await lastActive(session.family, 20 * MINUTE + 1000);
    const late = await refresh(cookie);
    expect(late.status).toBe(401);
    expect(late.body.data).toEqual({ idle: true });
  });

  test('activity reports closer than 30 seconds are not written again', async () => {
    expect(ACTIVITY_WRITE_INTERVAL_MS).toBe(30_000);
    const session = await login(await someone());
    await lastActive(session.family, 5 * MINUTE);
    await api(session.token).post('/auth/activity').expect(200);
    const first = (await head(session.family)).lastUserActivityAt.getTime();
    await pause(30);
    await api(session.token).post('/auth/activity').expect(200);
    expect((await head(session.family)).lastUserActivityAt.getTime()).toBe(first);
  });

  test('another person cannot report activity for a sign-in: only the access token says whose it is', async () => {
    const mimansa = await someone();
    const tirth = await person('Tirth', 1, passwordHash);
    const hers = await login(mimansa);
    const his = await login(tirth);
    await lastActive(hers.family, 19 * MINUTE);
    await api(his.token).post('/auth/activity', { family: hers.family, userId: String(mimansa._id) }).expect(200);
    expect(Date.now() - (await head(hers.family)).lastUserActivityAt.getTime()).toBeGreaterThan(18 * MINUTE);
  });
});

describe('races', () => {
  test('8. requests arriving together at an idle sign-in cannot revive it', async () => {
    const session = await login(await someone());
    await lastActive(session.family, 20 * MINUTE + 1000);
    const before = (await head(session.family)).lastUserActivityAt.getTime();
    const responses = await Promise.all([
      ...Array.from({ length: 4 }, () => api(session.token).post('/auth/activity')),
      ...Array.from({ length: 4 }, () => api(session.token).get('/auth/me')),
      refresh(session.cookie),
      refresh(session.cookie),
    ]);
    expect(responses.map((r) => r.status)).toEqual(Array(10).fill(401));
    expect((await RefreshTokenSession.find({ family: session.family })).every((s) => s.lastUserActivityAt.getTime() === before)).toBe(true);
    expect(await revoked(session.family)).toBe(true);
  });
});

describe('tabs, sockets and instances', () => {
  test('9. activity reported from one tab keeps another tab of the same sign-in going', async () => {
    const session = await login(await someone());
    const otherTab = (await refresh(session.cookie).expect(200)).body.data.accessToken; // same sign-in, own token
    await lastActive(session.family, 19 * MINUTE);
    await api(session.token).post('/auth/activity').expect(200); // the person works in the first tab
    await api(otherTab).get('/boards').expect(200);
  });

  test('10. a tab that only makes background requests does not keep the sign-in going', async () => {
    const session = await login(await someone());
    const idleTab = (await refresh(session.cookie).expect(200)).body.data.accessToken;
    await lastActive(session.family, 19 * MINUTE);
    for (let i = 0; i < 5; i += 1) await api(idleTab).get('/notifications').expect(200);
    await lastActive(session.family, 20 * MINUTE + 1000);
    expect((await api(idleTab).get('/notifications')).status).toBe(401);
    expect((await api(session.token).get('/auth/me')).status).toBe(401);
  });

  test('11. logging out still ends the sign-in at once', async () => {
    const session = await login(await someone());
    await request(app).post('/api/auth/logout').set('Origin', CLIENT_URL).set('Cookie', session.cookie).expect(200);
    expect((await api(session.token).get('/auth/me')).status).toBe(401);
    expect((await refresh(session.cookie)).status).toBe(401);
  });

  test('12. an idle sign-in cannot connect a socket, and its open sockets are closed once it is found idle', async () => {
    const session = await login(await someone());
    const socket = await connected(rt.connect({ token: session.token }));
    await lastActive(session.family, 21 * MINUTE);
    const refusal = await refused(rt.connect({ token: session.token }));
    expect(refusal.message).toBe('Your session has ended. Log in again.');
    expect(refusal.data).toEqual({ status: 401 });
    const closed = ended(socket);
    expect((await api(session.token).get('/auth/me')).status).toBe(401); // the server finds it idle
    expect(await closed).toBe('io server disconnect');
  });

  test('12b. a refresh that finds the sign-in idle also closes its sockets', async () => {
    const session = await login(await someone());
    const socket = await connected(rt.connect({ token: session.token }));
    await lastActive(session.family, 21 * MINUTE);
    const closed = ended(socket);
    expect((await refresh(session.cookie)).status).toBe(401);
    expect(await closed).toBe('io server disconnect');
  });

  test('13. the state is only in MongoDB: a change written by any instance applies on every request at once', async () => {
    // Two entry points of the same API (the in-process app and the listening HTTP server), with no
    // state of their own: an activity time written through one, or straight to the database as
    // another instance would, decides what the other answers next.
    const session = await login(await someone());
    const viaServer = (path) => request(rt.url).get(`/api${path}`).set('Authorization', `Bearer ${session.token}`);
    await lastActive(session.family, 19 * MINUTE);
    await api(session.token).post('/auth/activity').expect(200); // instance A
    await viaServer('/auth/me').expect(200); // instance B
    await lastActive(session.family, 20 * MINUTE + 1000); // as written elsewhere
    expect((await viaServer('/auth/me')).status).toBe(401);
    expect((await api(session.token).get('/auth/me')).status).toBe(401);
  });
});
