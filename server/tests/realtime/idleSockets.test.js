import http from 'node:http';
import { jest } from '@jest/globals';
import jwt from 'jsonwebtoken';
import { io as connectClient } from 'socket.io-client';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { RefreshTokenSession } from '../../src/models/index.js';
import { attachRealtime } from '../../src/realtime/io.js';
import { IDLE_SWEEP_MS, UNCONFIRMED_LIMIT_MS } from '../../src/realtime/idleSweep.js';
import { resetNoteDocs } from '../../src/services/noteDocs.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { IDLE_TIMEOUT_MS } from '../../src/services/auth/sessions.js';
import { counterValue, resetMetrics } from '../../src/utils/metrics.js';
import { useTestDatabase } from '../setup/database.js';
import {
  CLIENT_URL, PASSWORD, SECRET, connected, createBoard, join, nextEvent, pause, person, refused, workspaceOf,
} from './helpers.js';

// Sockets whose sign-in goes idle (20 minutes without reported activity), or is revoked, are
// disconnected by the server even if they never send anything (src/realtime/idleSweep.js). Time is
// controlled by setting the sign-in's last activity in the test database, and the sweep is run
// directly (the timer runs it every 30 seconds).
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

const MINUTE = 60_000;
let passwordHash;
let rt;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  resetMetrics();
  rt = await start();
});
afterEach(async () => {
  await rt.stop();
  resetNoteDocs();
});

// The API with Socket.io, as src/realtime/io.js attaches it. `redis`: the adapter's Redis.
async function start({ redis } = {}) {
  const server = http.createServer(app);
  const realtime = attachRealtime(server, { clientUrl: CLIENT_URL, ...(redis && { redis }) });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const clients = new Set();
  const connect = (token, namespace = '') => {
    const client = connectClient(`${url}${namespace}`, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
    clients.add(client);
    return client;
  };
  const stop = async () => {
    clients.forEach((client) => client.disconnect());
    await realtime.close();
    await new Promise((resolve) => { server.close(resolve); });
  };
  return { realtime, url, connect, stop, sweep: (now) => realtime.idleSweep.sweep(now) };
}

async function login(user) {
  const response = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);
  const token = response.body.data.accessToken;
  const cookie = response.headers['set-cookie'].find((c) => c.startsWith('syncspace_refresh=')).split(';')[0];
  return { token, cookie, family: jwt.decode(token).sid };
}
const api = (token) => ({
  get: (path) => request(app).get(`/api${path}`).set('Authorization', `Bearer ${token}`),
  post: (path, body) => request(app).post(`/api${path}`).set('Authorization', `Bearer ${token}`).send(body),
  patch: (path, body) => request(app).patch(`/api${path}`).set('Authorization', `Bearer ${token}`).send(body),
});
const lastActive = (family, ms) => RefreshTokenSession.updateMany({ family }, { $set: { lastUserActivityAt: new Date(Date.now() - ms) } });
const lastActivity = async (family) => (await RefreshTokenSession.findOne({ family, replacedBy: null })).lastUserActivityAt.getTime();
const ended = (client) => new Promise((resolve) => { client.once('disconnect', resolve); });
const inRoom = async (room, namespace = '/') => (await rt.realtime.io.of(namespace).in(room).fetchSockets()).map((s) => s.id);
const quietly = async (client, event, ms = 600) => {
  const seen = [];
  client.on(event, (payload) => seen.push(payload));
  await pause(ms);
  return seen;
};

async function team() {
  const [mimansa, tirth] = await Promise.all([person('Mimansa', 3, passwordHash), person('Tirth', 1, passwordHash)]);
  await workspaceOf(tirth, 'team-3', [[mimansa, 'member']]);
  return { mimansa, tirth };
}

describe('the sweep', () => {
  test('runs every 30 seconds on one shared timer, and gives up on an unconfirmable sign-in after 2 minutes', () => {
    expect(IDLE_SWEEP_MS).toBe(30_000);
    expect(UNCONFIRMED_LIMIT_MS).toBe(2 * MINUTE);
    expect(IDLE_TIMEOUT_MS).toBe(20 * MINUTE);
  });

  test('1. a socket that sends nothing is disconnected at the 20-minute boundary, and its sign-in ended', async () => {
    const { mimansa } = await team();
    const session = await login(mimansa);
    const socket = await connected(rt.connect(session.token));
    await lastActive(session.family, 20 * MINUTE - 5000);
    expect(await rt.sweep()).toMatchObject({ checked: 1, disconnected: 0 });
    expect(socket.connected).toBe(true);
    await lastActive(session.family, 20 * MINUTE + 1000);
    const closed = ended(socket);
    expect(await rt.sweep()).toMatchObject({ checked: 1, disconnected: 1 });
    expect(await closed).toBe('io server disconnect');
    expect(await RefreshTokenSession.countDocuments({ family: session.family, revokedAt: null })).toBe(0);
    expect(counterValue('sockets.idle_disconnects')).toBe(1);
  });

  test('2. activity reported before the boundary keeps the socket connected', async () => {
    const { mimansa } = await team();
    const session = await login(mimansa);
    const socket = await connected(rt.connect(session.token));
    await lastActive(session.family, 19 * MINUTE);
    await api(session.token).post('/auth/activity').expect(200);
    await rt.sweep();
    await pause(200);
    expect(socket.connected).toBe(true);
  });

  test('3–4. heartbeats, socket messages and reconnections never move the time', async () => {
    const { mimansa, tirth } = await team();
    const session = await login(mimansa);
    const board = await createBoard((await login(tirth)).token);
    await lastActive(session.family, 10 * MINUTE);
    const before = await lastActivity(session.family);
    const socket = await connected(rt.connect(session.token));
    // Socket.io's own ping/pong runs underneath; these are the app's messages.
    for (let i = 0; i < 3; i += 1) {
      await join(socket, { boardId: board.id });
      socket.emit('board:leave', { boardId: board.id });
      socket.emit('presence:update', { hello: true, boardId: null, cardId: null, location: 'Online' });
    }
    const again = await connected(rt.connect(session.token)); // a reconnection
    again.disconnect();
    await pause(300);
    expect(await lastActivity(session.family)).toBe(before);
    await lastActive(session.family, 20 * MINUTE + 1000);
    const closed = ended(socket);
    await rt.sweep();
    await closed;
  });

  test('5–6. every socket of the sign-in goes, in both namespaces; another sign-in of the same person stays', async () => {
    const { mimansa } = await team();
    const laptop = await login(mimansa);
    const phone = await login(mimansa);
    const tab1 = await connected(rt.connect(laptop.token));
    const tab2 = await connected(rt.connect(laptop.token));
    const notesTab = await connected(rt.connect(laptop.token, '/notes'));
    const phoneTab = await connected(rt.connect(phone.token));
    const phoneNotes = await connected(rt.connect(phone.token, '/notes'));
    await lastActive(laptop.family, 21 * MINUTE);
    const gone = [ended(tab1), ended(tab2), ended(notesTab)];
    expect(await rt.sweep()).toMatchObject({ checked: 2, disconnected: 3 });
    await Promise.all(gone);
    await pause(200);
    expect(phoneTab.connected).toBe(true);
    expect(phoneNotes.connected).toBe(true);
    await api(phone.token).get('/auth/me').expect(200);
  });

  test('7. an idle sign-in cannot connect again, in either namespace', async () => {
    const { mimansa } = await team();
    const session = await login(mimansa);
    await connected(rt.connect(session.token));
    await lastActive(session.family, 21 * MINUTE);
    await rt.sweep();
    for (const namespace of ['', '/notes']) {
      const refusal = await refused(rt.connect(session.token, namespace));
      expect(refusal.message).toBe('Your session has ended. Log in again.');
    }
  });

  test('8. a revoked sign-in loses its sockets, in both namespaces, even without the sweep', async () => {
    const { mimansa } = await team();
    const session = await login(mimansa);
    const main = await connected(rt.connect(session.token));
    const notes = await connected(rt.connect(session.token, '/notes'));
    const gone = [ended(main), ended(notes)];
    await request(app).post('/api/auth/logout').set('Origin', CLIENT_URL).set('Cookie', session.cookie).expect(200);
    expect(await Promise.all(gone)).toEqual(['io server disconnect', 'io server disconnect']);
  });

  test('a sign-in revoked where its sockets are not (another instance, no shared adapter) is caught by the sweep', async () => {
    const { mimansa } = await team();
    const session = await login(mimansa);
    const notes = await connected(rt.connect(session.token, '/notes'));
    // As another instance would: the revocation is saved, but no disconnect reaches this one.
    await RefreshTokenSession.updateMany({ family: session.family }, { $set: { revokedAt: new Date() } });
    const closed = ended(notes);
    expect(await rt.sweep()).toMatchObject({ disconnected: 1 });
    expect(await closed).toBe('io server disconnect');
  });
});

describe('what a socket of an idle sign-in can still receive: nothing', () => {
  test('9. a note it had open: it leaves the note room and gets no more edits', async () => {
    const { mimansa, tirth } = await team();
    const hers = await login(mimansa);
    const his = await login(tirth);
    const board = await createBoard(his.token);
    const note = (await api(his.token).post('/notes', { boardId: board.id, title: 'Live', clientMutationId: 'm_idle_note' }).expect(201)).body.data.note;
    const socket = await connected(rt.connect(hers.token, '/notes'));
    const joined = await socket.timeout(5000).emitWithAck('note:join', { noteId: note.id, stateVector: [0], clientId: 7 });
    expect(joined.error).toBeUndefined();
    expect(await inRoom(`note:${note.id}`, '/notes')).toContain(socket.id);
    await lastActive(hers.family, 21 * MINUTE);
    const closed = ended(socket);
    await rt.sweep();
    await closed;
    expect(await inRoom(`note:${note.id}`, '/notes')).toEqual([]);
    const seen = [];
    socket.on('note:update', (p) => seen.push(p));
    await api(his.token).patch(`/notes/${note.id}`, { title: 'Changed', clientMutationId: 'm_idle_note_2' });
    await pause(400);
    expect(seen).toEqual([]);
  });

  test('10. its board and workspace rooms: no board events or presence after it is ended', async () => {
    const { mimansa, tirth } = await team();
    const hers = await login(mimansa);
    const his = await login(tirth);
    const board = await createBoard(his.token);
    const socket = await connected(rt.connect(hers.token));
    expect(await join(socket, { boardId: board.id })).toEqual({ version: expect.any(Number) });
    socket.emit('presence:update', { hello: true, boardId: null, cardId: null, location: 'Online' });
    await pause(300);
    expect(await inRoom(`board:${board.id}`)).toContain(socket.id);
    await lastActive(hers.family, 21 * MINUTE);
    const closed = ended(socket);
    await rt.sweep();
    await closed;
    expect(await inRoom(`board:${board.id}`)).toEqual([]);
    expect((await rt.realtime.io.fetchSockets()).filter((s) => s.data.identity.family === hers.family)).toEqual([]);
    // His tab still gets the board's events; hers, ended, gets nothing.
    const watcher = await connected(rt.connect(his.token));
    await join(watcher, { boardId: board.id });
    const herEvents = quietly(socket, 'list:created');
    const event = nextEvent(watcher, 'list:created');
    await api(his.token).post(`/boards/${board.id}/lists`, { name: 'After', clientMutationId: 'm_idle_list' }).expect(200);
    expect(await event).toBeDefined();
    expect(await herEvents).toEqual([]);
  });

  test('11. nothing is left behind: token timers and the sweep\'s own records are cleared', async () => {
    const { mimansa } = await team();
    const session = await login(mimansa);
    const a = await connected(rt.connect(session.token));
    const b = await connected(rt.connect(session.token));
    await rt.sweep();
    expect(rt.realtime.expiryTimers.size).toBe(2);
    expect(rt.realtime.idleSweep.tracked()).toBe(1);
    await lastActive(session.family, 21 * MINUTE);
    const gone = [ended(a), ended(b)];
    await rt.sweep();
    await Promise.all(gone);
    await pause(100);
    expect(rt.realtime.expiryTimers.size).toBe(0);
    expect(rt.realtime.idleSweep.tracked()).toBe(0);
    expect(await rt.sweep()).toEqual({ checked: 0, disconnected: 0, failed: 0 });
  });
});

describe('when the database or Redis is unavailable', () => {
  test('a database error is not taken as "active": the socket stays briefly, then is closed after 2 minutes unconfirmed', async () => {
    const { mimansa } = await team();
    const session = await login(mimansa);
    const socket = await connected(rt.connect(session.token));
    const exists = RefreshTokenSession.exists;
    RefreshTokenSession.exists = () => Promise.reject(new Error('connection lost'));
    try {
      expect(await rt.sweep()).toMatchObject({ disconnected: 0, failed: 1 });
      expect(socket.connected).toBe(true);
      const closed = ended(socket);
      expect(await rt.sweep(new Date(Date.now() + UNCONFIRMED_LIMIT_MS + 1000))).toMatchObject({ disconnected: 1 });
      expect(await closed).toBe('io server disconnect');
    } finally {
      RefreshTokenSession.exists = exists;
    }
    expect(counterValue('sockets.session_check_failures')).toBe(1);
  });

  test('13. with Redis configured but down (the adapter stays in memory), idle sockets are still closed', async () => {
    await rt.stop();
    rt = await start({ redis: { client: () => null, ready: () => false, onStatus: () => () => {} } });
    const { mimansa } = await team();
    const session = await login(mimansa);
    const socket = await connected(rt.connect(session.token));
    await lastActive(session.family, 21 * MINUTE);
    const closed = ended(socket);
    await rt.sweep();
    expect(await closed).toBe('io server disconnect');
  });

  test('sweeps never overlap: a second call while one runs gets the same run', async () => {
    const { mimansa } = await team();
    await connected(rt.connect((await login(mimansa)).token));
    const first = rt.sweep();
    const second = rt.sweep();
    expect(second).toBe(first);
    await first;
  });
});
