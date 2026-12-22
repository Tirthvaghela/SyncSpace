import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, MutationRecord } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';
import {
  SECRET, connected, createBoard, join, pause, person, signIn, startRealtimeServer, workspaceOf,
} from './helpers.js';

// What open connections see when a member's role changes or they are removed: notification:new,
// workspace:member-updated / workspace:member-removed, board rooms left, presence "left", and no
// way back in on the same socket. Standalone database.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

const P = 'presence:update';
const ONLINE = { boardId: null, cardId: null, location: 'Online' };
let passwordHash;
let rt;
let seq = 0;
const mid = () => { seq += 1; return `m_memev_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword('correct-horse-battery-9'); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  rt = await startRealtimeServer();
});
afterEach(async () => {
  await rt.stop();
  jest.restoreAllMocks();
});

function record(client) {
  const events = [];
  client.onAny((name, payload) => events.push({ name, payload }));
  return events;
}
const named = (events, name) => events.filter((e) => e.name === name);
async function until(check, ms = 3000) {
  const start = Date.now();
  while (!(await check()) && Date.now() - start < ms) await pause(20);
}
const quiet = () => pause(500);
const inRoom = async (room) => (await rt.realtime.io.in(room).fetchSockets()).map((s) => s.id);
const authed = (call, token) => call.set('Authorization', `Bearer ${token}`);
const api = {
  role: (token, userId, role, clientMutationId = mid()) => authed(request(app).patch(`/api/workspace/members/${userId}`), token).send({ role, clientMutationId }),
  remove: (token, userId, clientMutationId = mid()) => authed(request(app).delete(`/api/workspace/members/${userId}`), token).send({ clientMutationId }),
  addCard: (token, boardId, listId) => authed(request(app).post(`/api/boards/${boardId}/cards`), token).send({ listId, title: 'Card', position: 1, clientMutationId: mid() }),
};
const id = (user) => String(user._id);

// Owner, admin, member and viewer, each with one tab that is online (presence) and, for the
// first three, in the board's room. The board is shared with nobody.
async function team() {
  const [owner, admin, member, viewer] = await Promise.all(['Tirth', 'Aadarsh', 'Mimansa', 'Vera'].map((n, i) => person(n, i + 1, passwordHash)));
  const workspace = await workspaceOf(owner, 'team-3', [[admin, 'admin'], [member, 'member'], [viewer, 'viewer']]);
  const people = { owner, admin, member, viewer };
  const tokens = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([k, u]) => [k, await signIn(u)])));
  const board = await createBoard(tokens.owner);
  const { lists } = (await authed(request(app).get(`/api/boards/${board.id}`), tokens.owner)).body.data;
  const sockets = {};
  const seen = {};
  for (const [key, token] of Object.entries(tokens)) {
    sockets[key] = await connected(rt.connect({ token }));
    seen[key] = record(sockets[key]);
    sockets[key].emit(P, { hello: true, ...ONLINE });
  }
  await until(async () => (await inRoom(`workspace:${workspace._id}`)).length === 4);
  for (const key of ['owner', 'admin', 'member']) await join(sockets[key], { boardId: board.id });
  await quiet();
  for (const key of Object.keys(seen)) seen[key].length = 0; // only what happens from here
  return { ...people, workspace, tokens, board, lists, sockets, seen };
}

describe('a role change', () => {
  test('the member is told first (notification:new), then every member\'s tabs get workspace:member-updated', async () => {
    const t = await team();
    const clientMutationId = mid();
    const { member } = (await api.role(t.tokens.owner, id(t.member), 'admin', clientMutationId).expect(200)).body.data;
    const expected = { workspaceId: String(t.workspace._id), actorId: id(t.owner), clientMutationId, member };
    for (const key of ['owner', 'admin', 'member', 'viewer']) {
      await until(() => named(t.seen[key], 'workspace:member-updated').length === 1);
      expect(named(t.seen[key], 'workspace:member-updated').map((e) => e.payload)).toEqual([expected]);
    }
    expect(t.seen.member.map((e) => e.name)).toEqual(['notification:new', 'workspace:member-updated']);
    expect(named(t.seen.member, 'notification:new')[0].payload).toMatchObject({ type: 'role', text: 'changed your role to Admin', actorId: id(t.owner), boardId: null });
  });

  test('the order holds even when the notification is slow: nothing about the change goes out before it', async () => {
    const t = await team();
    // The notification's lookup (card display ids) waits at a barrier.
    const original = Card.find.bind(Card);
    let release;
    let arrive;
    const gate = new Promise((resolve) => { release = resolve; });
    const reached = new Promise((resolve) => { arrive = resolve; });
    jest.spyOn(Card, 'find').mockImplementationOnce((...args) => {
      arrive();
      const query = original(...args);
      return { then: (ok, ko) => gate.then(() => query).then(ok, ko) };
    });
    const changing = api.role(t.tokens.owner, id(t.member), 'admin').then((r) => r);
    await reached;
    await quiet();
    for (const key of ['owner', 'admin', 'member', 'viewer']) expect(t.seen[key]).toEqual([]);
    release();
    expect((await changing).status).toBe(200);
    await until(() => named(t.seen.member, 'workspace:member-updated').length === 1);
    expect(t.seen.member.map((e) => e.name)).toEqual(['notification:new', 'workspace:member-updated']);
  });

  test('made a Viewer: their tab leaves the rooms of boards not shared with them at once, and hears nothing more from them', async () => {
    const t = await team();
    const room = `board:${t.board.id}`;
    expect(await inRoom(room)).toContain(t.sockets.member.id);
    await api.role(t.tokens.admin, id(t.member), 'viewer').expect(200);
    expect(await inRoom(room)).not.toContain(t.sockets.member.id);
    await api.addCard(t.tokens.owner, t.board.id, t.lists[0].id).expect(201);
    await until(() => named(t.seen.admin, 'card:created').length === 1);
    await quiet();
    expect(named(t.seen.member, 'card:created')).toEqual([]);
    // Shared with them afterwards, they may join again.
    await Board.updateOne({ _id: t.board.id }, { viewers: [t.member._id] });
    expect(await join(t.sockets.member, { boardId: t.board.id })).toEqual({ version: expect.any(Number) });
  });

  test('the same role again, a refused change and a failed one send nothing', async () => {
    const t = await team();
    await api.role(t.tokens.owner, id(t.member), 'member').expect(200);
    await api.role(t.tokens.member, id(t.viewer), 'member').expect(403);
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
    await api.role(t.tokens.owner, id(t.member), 'viewer').expect(500);
    await quiet();
    for (const key of ['owner', 'admin', 'member', 'viewer']) expect(t.seen[key]).toEqual([]);
  });
});

describe('a removal', () => {
  test('the removed member is told, leaves every board room and the workspace\'s presence; the others see them leave and get workspace:member-removed', async () => {
    const t = await team();
    const memberTab = t.sockets.member.id;
    const clientMutationId = mid();
    await api.remove(t.tokens.owner, id(t.member), clientMutationId).expect(200);
    // Out of the rooms already when the request answers.
    expect(await inRoom(`board:${t.board.id}`)).not.toContain(memberTab);
    expect(await inRoom(`workspace:${t.workspace._id}`)).not.toContain(memberTab);
    const removed = { workspaceId: String(t.workspace._id), actorId: id(t.owner), clientMutationId, userId: id(t.member) };
    for (const key of ['owner', 'admin', 'viewer']) {
      await until(() => named(t.seen[key], 'workspace:member-removed').length === 1);
      expect(named(t.seen[key], 'workspace:member-removed').map((e) => e.payload)).toEqual([removed]);
      await until(() => named(t.seen[key], P).some((e) => e.payload.userId === id(t.member) && e.payload.left));
    }
    await until(() => named(t.seen.member, 'workspace:member-removed').length === 1);
    expect(t.seen.member.map((e) => e.name)).toEqual(['notification:new', 'workspace:member-removed']);
    expect(named(t.seen.member, 'notification:new')[0].payload).toMatchObject({ type: 'role', text: 'removed you from Space team-3', boardId: null });
  });

  test('on the same socket, a removed member cannot join a board again, hears no board event, and shows no presence', async () => {
    const t = await team();
    await api.remove(t.tokens.admin, id(t.member)).expect(200);
    await quiet();
    t.seen.member.length = 0;
    t.seen.owner.length = 0;
    expect((await join(t.sockets.member, { boardId: t.board.id })).error.status).toBe(403);
    await api.addCard(t.tokens.owner, t.board.id, t.lists[0].id).expect(201);
    t.sockets.member.emit(P, { hello: true, ...ONLINE });
    await until(() => named(t.seen.owner, 'card:created').length === 1);
    await quiet();
    expect(t.seen.member).toEqual([]);
    expect(named(t.seen.owner, P)).toEqual([]); // the removed member's update showed nothing
  });

  test('leaving works the same for the others; the one leaving gets no notification', async () => {
    const t = await team();
    await api.remove(t.tokens.viewer, id(t.viewer)).expect(200);
    await until(() => named(t.seen.owner, 'workspace:member-removed').length === 1);
    await until(() => named(t.seen.viewer, 'workspace:member-removed').length === 1);
    expect(named(t.seen.viewer, 'notification:new')).toEqual([]);
    expect(await inRoom(`workspace:${t.workspace._id}`)).not.toContain(t.sockets.viewer.id);
  });

  test('a removal that fails sends nothing and leaves every room as it was', async () => {
    const t = await team();
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
    await api.remove(t.tokens.owner, id(t.member)).expect(500);
    await quiet();
    for (const key of ['owner', 'admin', 'member', 'viewer']) expect(t.seen[key]).toEqual([]);
    expect(await inRoom(`board:${t.board.id}`)).toContain(t.sockets.member.id);
    expect(await inRoom(`workspace:${t.workspace._id}`)).toContain(t.sockets.member.id);
  });
});
