import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { MutationRecord } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';
import {
  SECRET, connected, createBoard, join, pause, person, signIn, startRealtimeServer, workspaceOf,
} from './helpers.js';

// What open connections see when a board is shared with a Viewer or no longer is:
// notification:new, then board:shared / board:unshared to the Viewer only; on revoke, the
// Viewer's sockets leave the board's room and their presence stops showing the board, and the
// places of others on it are hidden from them again. Standalone database.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

const P = 'presence:update';
const ONLINE = { boardId: null, cardId: null, location: 'Online' };
let passwordHash;
let rt;
let seq = 0;
const mid = () => { seq += 1; return `m_shareev_${seq}`; };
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
  share: (token, boardId, userId, clientMutationId = mid()) => authed(request(app).put(`/api/boards/${boardId}/viewers/${userId}`), token).send({ clientMutationId }),
  unshare: (token, boardId, userId, clientMutationId = mid()) => authed(request(app).delete(`/api/boards/${boardId}/viewers/${userId}`), token).send({ clientMutationId }),
  addCard: (token, boardId, listId) => authed(request(app).post(`/api/boards/${boardId}/cards`), token).send({ listId, title: 'Card', position: 1, clientMutationId: mid() }),
};
const id = (user) => String(user._id);

// Owner (online, on the board, in its room), a member online, and a Viewer online.
async function team() {
  const [owner, member, viewer] = await Promise.all(['Tirth', 'Mimansa', 'Vera'].map((n, i) => person(n, i + 1, passwordHash)));
  const workspace = await workspaceOf(owner, 'team-3', [[member, 'member'], [viewer, 'viewer']]);
  const people = { owner, member, viewer };
  const tokens = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([k, u]) => [k, await signIn(u)])));
  const board = await createBoard(tokens.owner);
  const { lists } = (await authed(request(app).get(`/api/boards/${board.id}`), tokens.owner)).body.data;
  const sockets = {};
  const seen = {};
  for (const [key, token] of Object.entries(tokens)) {
    sockets[key] = await connected(rt.connect({ token }));
    seen[key] = record(sockets[key]);
  }
  sockets.member.emit(P, { hello: true, ...ONLINE });
  sockets.viewer.emit(P, { hello: true, ...ONLINE });
  await until(async () => (await inRoom(`workspace:${workspace._id}`)).length === 2);
  sockets.owner.emit(P, { hello: true, boardId: board.id, cardId: null, location: 'x' });
  await until(async () => (await inRoom(`workspace:${workspace._id}`)).length === 3);
  await join(sockets.owner, { boardId: board.id });
  await quiet();
  for (const key of Object.keys(seen)) seen[key].length = 0;
  return { ...people, workspace, tokens, board, lists, sockets, seen };
}

test('sharing: the Viewer is told first, then gets board:shared with the board as their list shows it; nobody else hears anything', async () => {
  const t = await team();
  const clientMutationId = mid();
  await api.share(t.tokens.owner, t.board.id, id(t.viewer), clientMutationId).expect(200);
  await until(() => named(t.seen.viewer, 'board:shared').length === 1);
  const listed = (await authed(request(app).get('/api/boards'), t.tokens.viewer)).body.data[0];
  const { counts, ...board } = listed;
  expect(named(t.seen.viewer, 'board:shared')[0].payload).toEqual({ boardId: t.board.id, actorId: id(t.owner), clientMutationId, board });
  expect(t.seen.viewer.filter((e) => e.name !== P).map((e) => e.name)).toEqual(['notification:new', 'board:shared']);
  // Now allowed to see where the owner is: the fresh snapshot names the board.
  await until(() => named(t.seen.viewer, P).some((e) => e.payload.userId === id(t.owner) && e.payload.boardId === t.board.id));
  await quiet();
  expect(t.seen.owner).toEqual([]);
  expect(t.seen.member).toEqual([]);
  expect(await join(t.sockets.viewer, { boardId: t.board.id })).toEqual({ version: expect.any(Number) });
});

test('revoking: told, board:unshared, out of the room at once, no more board events, and no presence on that board either way', async () => {
  const t = await team();
  await api.share(t.tokens.owner, t.board.id, id(t.viewer)).expect(200);
  await join(t.sockets.viewer, { boardId: t.board.id });
  t.sockets.viewer.emit(P, { boardId: t.board.id, cardId: null, location: 'x' });
  await until(() => named(t.seen.member, P).some((e) => e.payload.userId === id(t.viewer) && e.payload.boardId === t.board.id));
  for (const key of Object.keys(t.seen)) t.seen[key].length = 0;

  const clientMutationId = mid();
  await api.unshare(t.tokens.owner, t.board.id, id(t.viewer), clientMutationId).expect(200);
  // Out of the room when the request answers.
  expect(await inRoom(`board:${t.board.id}`)).not.toContain(t.sockets.viewer.id);
  await until(() => named(t.seen.viewer, 'board:unshared').length === 1);
  expect(named(t.seen.viewer, 'board:unshared')[0].payload).toEqual({ boardId: t.board.id, actorId: id(t.owner), clientMutationId });
  expect(t.seen.viewer.filter((e) => e.name !== P).map((e) => e.name)).toEqual(['notification:new', 'board:unshared']);
  // The others now see the Viewer as just "Online".
  await until(() => named(t.seen.member, P).some((e) => e.payload.userId === id(t.viewer) && e.payload.location === 'Online'));
  // And the Viewer no longer sees where the owner is on that board.
  await until(() => named(t.seen.viewer, P).some((e) => e.payload.userId === id(t.owner) && e.payload.location === 'Online'));
  expect(named(t.seen.viewer, P).filter((e) => e.payload.boardId === t.board.id)).toEqual([]);

  t.seen.viewer.length = 0;
  await api.addCard(t.tokens.owner, t.board.id, t.lists[0].id).expect(201);
  await until(() => named(t.seen.owner, 'card:created').length === 1);
  await quiet();
  expect(named(t.seen.viewer, 'card:created')).toEqual([]);
  expect((await join(t.sockets.viewer, { boardId: t.board.id })).error.status).toBe(403);
});

test('sharing again, revoking what was not shared, refused and failed requests, and repeats send nothing', async () => {
  const t = await team();
  await api.unshare(t.tokens.owner, t.board.id, id(t.viewer)).expect(200);
  await api.share(t.tokens.member, t.board.id, id(t.viewer)).expect(403);
  jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
  await api.share(t.tokens.owner, t.board.id, id(t.viewer)).expect(500);
  await quiet();
  expect(t.seen.viewer).toEqual([]);
  const clientMutationId = mid();
  await api.share(t.tokens.owner, t.board.id, id(t.viewer), clientMutationId).expect(200);
  await until(() => named(t.seen.viewer, 'board:shared').length === 1);
  await api.share(t.tokens.owner, t.board.id, id(t.viewer), clientMutationId).expect(200); // repeat
  await api.share(t.tokens.owner, t.board.id, id(t.viewer)).expect(200); // already shared
  await quiet();
  expect(named(t.seen.viewer, 'board:shared')).toHaveLength(1);
  expect(named(t.seen.viewer, 'notification:new')).toHaveLength(1);
});
