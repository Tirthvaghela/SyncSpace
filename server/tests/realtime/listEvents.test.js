import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, List, Membership, MutationRecord, User } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';
import {
  SECRET, connected, createBoard, join, pause, person, signIn, startRealtimeServer, workspaceOf,
} from './helpers.js';

// list:created after POST /api/boards/:id/lists, as the mock sends it
// (client/src/mocks/handlers/boards.js, publish(ctx, board, 'list:created', { list })) and the
// frontend applies it (client/src/services/realtime/connection.js, putList). Standalone database.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

let passwordHash;
let rt;
let seq = 0;
const mid = () => { seq += 1; return `m_${seq}`; };
const newListId = () => { seq += 1; return `list_ev_${seq}`; };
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
async function until(events, name, count, ms = 3000) {
  const start = Date.now();
  while (named(events, name).length < count && Date.now() - start < ms) await pause(20);
  return named(events, name);
}
const quiet = async (events, name, ms = 600) => { await pause(ms); return named(events, name); };

// Owner and member in the board room; a Viewer connected (not in the room unless shared).
async function team() {
  const [owner, member, viewer] = await Promise.all([person('Tirth', 1, passwordHash), person('Mimansa', 3, passwordHash), person('Priyanka', 4, passwordHash)]);
  const workspace = await workspaceOf(owner, 'team-3', [[member, 'member'], [viewer, 'viewer']]);
  const tokens = { owner: await signIn(owner), member: await signIn(member), viewer: await signIn(viewer) };
  const board = await createBoard(tokens.owner);
  const sockets = {
    owner: await connected(rt.connect({ token: tokens.owner })),
    member: await connected(rt.connect({ token: tokens.member })),
    viewer: await connected(rt.connect({ token: tokens.viewer })),
  };
  await join(sockets.owner, { boardId: board.id });
  await join(sockets.member, { boardId: board.id });
  const seen = { owner: record(sockets.owner), member: record(sockets.member), viewer: record(sockets.viewer) };
  return { owner, member, viewer, workspace, tokens, board, sockets, seen };
}
const addList = (token, boardId, body) => request(app).post(`/api/boards/${boardId}/lists`).set('Authorization', `Bearer ${token}`).send(body);
const body = (overrides = {}) => ({ id: newListId(), name: 'QA', clientMutationId: mid(), ...overrides });

describe('list:created', () => {
  test('carries { boardId, version, actorId, clientMutationId, list }, the list as in the response, to the sender and to other members', async () => {
    const t = await team();
    const sent = body({ name: 'Blocked' });
    const response = (await addList(t.tokens.member, t.board.id, sent).expect(200)).body.data;
    const expected = { boardId: t.board.id, version: response.version, actorId: String(t.member._id), clientMutationId: sent.clientMutationId, list: response.list };
    const [toSender] = await until(t.seen.member, 'list:created', 1);
    const [toOwner] = await until(t.seen.owner, 'list:created', 1);
    expect(toSender.payload).toEqual(expected);
    expect(toOwner.payload).toEqual(expected);
    expect(response.list).toEqual({ id: sent.id, boardId: t.board.id, name: 'Blocked', position: 6, archived: false, stage: null, collapsed: false });
    expect(await quiet(t.seen.owner, 'list:created')).toHaveLength(1);
    // Nothing else is sent for a new list.
    expect(t.seen.owner.map((e) => e.name)).toEqual(['list:created']);
  });

  test('a list made without an id: the event carries the id the server made', async () => {
    const t = await team();
    const response = (await addList(t.tokens.owner, t.board.id, { name: 'No id', clientMutationId: mid() }).expect(200)).body.data;
    const [event] = await until(t.seen.member, 'list:created', 1);
    expect(event.payload.list.id).toBe(response.list.id);
    expect(event.payload.list.id).toMatch(/^list_/);
  });

  test('arrives only once the list can be read: GET /api/boards/:id already has it', async () => {
    const t = await team();
    const reads = [];
    t.sockets.member.on('list:created', async ({ list }) => {
      const { lists } = (await request(app).get(`/api/boards/${t.board.id}`).set('Authorization', `Bearer ${t.tokens.member}`)).body.data;
      reads.push(lists.some((l) => l.id === list.id));
    });
    await addList(t.tokens.owner, t.board.id, body()).expect(200);
    const start = Date.now();
    while (!reads.length && Date.now() - start < 3000) await pause(20);
    expect(reads).toEqual([true]);
  });

  test('versions follow one another: each event is one higher than the last', async () => {
    const t = await team();
    for (let i = 0; i < 3; i += 1) await addList(t.tokens.owner, t.board.id, body({ name: `L${i}` })).expect(200);
    const events = await until(t.seen.member, 'list:created', 3);
    const versions = events.map((e) => e.payload.version);
    expect(versions).toEqual([versions[0], versions[0] + 1, versions[0] + 2]);
    expect(versions[2]).toBe((await Board.findById(t.board.id)).version);
  });
});

describe('who receives list:created', () => {
  test('a Viewer only for a board shared with them', async () => {
    const t = await team();
    await expect(join(t.sockets.viewer, { boardId: t.board.id })).resolves.toMatchObject({ error: { status: 403 } });
    await addList(t.tokens.owner, t.board.id, body()).expect(200);
    expect(await quiet(t.seen.viewer, 'list:created')).toEqual([]);
    await Board.updateOne({ _id: t.board.id }, { $addToSet: { viewers: t.viewer._id } });
    await join(t.sockets.viewer, { boardId: t.board.id });
    await addList(t.tokens.owner, t.board.id, body()).expect(200);
    expect(await until(t.seen.viewer, 'list:created', 1)).toHaveLength(1);
  });

  test('a member removed from the workspace stops receiving', async () => {
    const t = await team();
    await Membership.deleteOne({ user: t.member._id });
    await addList(t.tokens.owner, t.board.id, body()).expect(200);
    await until(t.seen.owner, 'list:created', 1);
    expect(await quiet(t.seen.member, 'list:created')).toEqual([]);
  });

  test('a member whose active workspace changed stops receiving', async () => {
    const t = await team();
    await User.updateOne({ _id: t.member._id }, { activeWorkspace: null });
    await addList(t.tokens.owner, t.board.id, body()).expect(200);
    await until(t.seen.owner, 'list:created', 1);
    expect(await quiet(t.seen.member, 'list:created')).toEqual([]);
  });

  test('another workspace hears nothing', async () => {
    const t = await team();
    const manish = await person('Manish', 5, passwordHash);
    await workspaceOf(manish, 'elsewhere');
    const theirToken = await signIn(manish);
    const theirBoard = await createBoard(theirToken, 'Theirs');
    const theirs = await connected(rt.connect({ token: theirToken }));
    await join(theirs, { boardId: theirBoard.id });
    const heard = record(theirs);
    await addList(t.tokens.owner, t.board.id, body()).expect(200);
    await until(t.seen.owner, 'list:created', 1);
    expect(await quiet(heard, 'list:created')).toEqual([]);
  });
});

describe('only committed, first-time lists are sent', () => {
  test('a repeat with the same clientMutationId sends nothing again, even when the copies arrive together', async () => {
    const t = await team();
    const sent = body();
    await Promise.all([addList(t.tokens.owner, t.board.id, sent), addList(t.tokens.owner, t.board.id, sent)]);
    await addList(t.tokens.owner, t.board.id, sent).expect(200);
    await until(t.seen.member, 'list:created', 1);
    expect(await quiet(t.seen.member, 'list:created')).toHaveLength(1);
    expect(await List.countDocuments({ clientId: sent.id })).toBe(1);
  });

  test('refused requests send nothing: a bad name, a Viewer, a taken id, a reused clientMutationId', async () => {
    const t = await team();
    const first = body();
    await addList(t.tokens.owner, t.board.id, first).expect(200);
    await until(t.seen.member, 'list:created', 1);
    await addList(t.tokens.owner, t.board.id, body({ name: '' })).expect(400);
    await addList(t.tokens.viewer, t.board.id, body()).expect(403);
    await addList(t.tokens.owner, t.board.id, body({ id: first.id })).expect(409);
    await addList(t.tokens.owner, t.board.id, { ...first, name: 'Other' }).expect(409);
    expect(await quiet(t.seen.member, 'list:created')).toHaveLength(1);
  });

  test.each([
    ['the list insert', () => jest.spyOn(List, 'create').mockRejectedValueOnce(new Error('disk full'))],
    ['the board version', () => jest.spyOn(Board, 'findOneAndUpdate').mockRejectedValueOnce(new Error('disk full'))],
    ['the repeat record', () => jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'))],
  ])('%s fails and is undone: nothing is sent', async (_, fail) => {
    const t = await team();
    fail();
    await addList(t.tokens.owner, t.board.id, body()).expect(500);
    expect(await quiet(t.seen.member, 'list:created')).toEqual([]);
    expect(await quiet(t.seen.owner, 'list:created')).toEqual([]);
  });

  test('versions only go up: after a failed create, the next event is higher than every earlier one', async () => {
    const t = await team();
    await addList(t.tokens.owner, t.board.id, body()).expect(200);
    const [first] = await until(t.seen.member, 'list:created', 1);
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
    await addList(t.tokens.owner, t.board.id, body()).expect(500);
    await addList(t.tokens.owner, t.board.id, body()).expect(200);
    const events = await until(t.seen.member, 'list:created', 2);
    expect(events[1].payload.version).toBeGreaterThan(first.payload.version + 1); // the failed one's version is skipped, never reused
  });

  test('a failure while publishing never fails the request', async () => {
    const t = await team();
    jest.spyOn(Board, 'findById').mockRejectedValueOnce(new Error('connection reset')); // the recipients' access check
    await addList(t.tokens.owner, t.board.id, body()).expect(200);
    expect(await List.countDocuments({ clientId: { $exists: true } })).toBe(1);
  });
});

// ---------- list:updated, after PATCH /api/lists/:id ----------

const patchList = (token, id, sent) => request(app).patch(`/api/lists/${id}`).set('Authorization', `Bearer ${token}`).send(sent);
// A team whose board has "QA" added in the app; the list:created of that is already received.
async function withList() {
  const t = await team();
  const { list } = (await addList(t.tokens.owner, t.board.id, body({ id: newListId(), name: 'QA' })).expect(200)).body.data;
  await until(t.seen.member, 'list:created', 1);
  await until(t.seen.owner, 'list:created', 1);
  return { ...t, list };
}

describe('list:updated', () => {
  test('carries { boardId, version, actorId, clientMutationId, list }, the list as in the response, to the sender and to other members', async () => {
    const t = await withList();
    const sent = { name: 'Ready for QA', archived: true, clientMutationId: mid() };
    const response = (await patchList(t.tokens.member, t.list.id, sent).expect(200)).body.data;
    const expected = { boardId: t.board.id, version: response.version, actorId: String(t.member._id), clientMutationId: sent.clientMutationId, list: response.list };
    const [toSender] = await until(t.seen.member, 'list:updated', 1);
    const [toOwner] = await until(t.seen.owner, 'list:updated', 1);
    expect(toSender.payload).toEqual(expected);
    expect(toOwner.payload).toEqual(expected);
    expect(response.list).toMatchObject({ id: t.list.id, name: 'Ready for QA', archived: true });
    expect(await quiet(t.seen.owner, 'list:updated')).toHaveLength(1);
  });

  test('an empty change is sent too, with the next version, as the mock does', async () => {
    const t = await withList();
    const { version } = (await patchList(t.tokens.owner, t.list.id, { clientMutationId: mid() }).expect(200)).body.data;
    const [event] = await until(t.seen.member, 'list:updated', 1);
    expect(event.payload.version).toBe(version);
    expect(event.payload.list).toMatchObject({ id: t.list.id, name: 'QA', archived: false });
  });

  test('archive and unarchive: two events with consecutive versions', async () => {
    const t = await withList();
    await patchList(t.tokens.owner, t.list.id, { archived: true, clientMutationId: mid() }).expect(200);
    await patchList(t.tokens.owner, t.list.id, { archived: false, clientMutationId: mid() }).expect(200);
    const events = await until(t.seen.member, 'list:updated', 2);
    expect(events.map((e) => e.payload.list.archived)).toEqual([true, false]);
    expect(events[1].payload.version).toBe(events[0].payload.version + 1);
  });

  test('a Viewer receives it only for a board shared with them', async () => {
    const t = await withList();
    await patchList(t.tokens.owner, t.list.id, { name: 'One', clientMutationId: mid() }).expect(200);
    expect(await quiet(t.seen.viewer, 'list:updated')).toEqual([]);
    await Board.updateOne({ _id: t.board.id }, { $addToSet: { viewers: t.viewer._id } });
    await join(t.sockets.viewer, { boardId: t.board.id });
    await patchList(t.tokens.owner, t.list.id, { name: 'Two', clientMutationId: mid() }).expect(200);
    const [event] = await until(t.seen.viewer, 'list:updated', 1);
    expect(event.payload.list.name).toBe('Two');
  });

  test('a member removed from the workspace receives nothing', async () => {
    const t = await withList();
    await Membership.deleteOne({ user: t.member._id });
    await patchList(t.tokens.owner, t.list.id, { name: 'One', clientMutationId: mid() }).expect(200);
    await until(t.seen.owner, 'list:updated', 1);
    expect(await quiet(t.seen.member, 'list:updated')).toEqual([]);
  });

  test('a member whose active workspace changed receives nothing', async () => {
    const t = await withList();
    await User.updateOne({ _id: t.member._id }, { activeWorkspace: null });
    await patchList(t.tokens.owner, t.list.id, { name: 'One', clientMutationId: mid() }).expect(200);
    await until(t.seen.owner, 'list:updated', 1);
    expect(await quiet(t.seen.member, 'list:updated')).toEqual([]);
  });
});

describe('only committed, first-time list updates are sent', () => {
  test('a repeat sends nothing again, even when the copies arrive together', async () => {
    const t = await withList();
    const sent = { name: 'Once', clientMutationId: mid() };
    await Promise.all([patchList(t.tokens.owner, t.list.id, sent), patchList(t.tokens.owner, t.list.id, sent)]);
    await patchList(t.tokens.owner, t.list.id, sent).expect(200);
    await until(t.seen.member, 'list:updated', 1);
    expect(await quiet(t.seen.member, 'list:updated')).toHaveLength(1);
  });

  test('refused requests send nothing: a bad name, a bad archived, an unknown field, a Viewer, an unknown list, a reused clientMutationId', async () => {
    const t = await withList();
    const first = { name: 'First', clientMutationId: mid() };
    await patchList(t.tokens.owner, t.list.id, first).expect(200);
    await until(t.seen.member, 'list:updated', 1);
    await patchList(t.tokens.owner, t.list.id, { name: '', clientMutationId: mid() }).expect(400);
    await patchList(t.tokens.owner, t.list.id, { archived: 'yes', clientMutationId: mid() }).expect(400);
    await patchList(t.tokens.owner, t.list.id, { stage: 'done', clientMutationId: mid() }).expect(400);
    await patchList(t.tokens.viewer, t.list.id, { name: 'X', clientMutationId: mid() }).expect(403);
    await patchList(t.tokens.owner, 'list_unknown', { name: 'X', clientMutationId: mid() }).expect(404);
    await patchList(t.tokens.owner, t.list.id, { ...first, name: 'Other' }).expect(409);
    expect(await quiet(t.seen.member, 'list:updated')).toHaveLength(1);
  });

  test.each([
    ['the board version', () => jest.spyOn(Board, 'findOneAndUpdate').mockRejectedValueOnce(new Error('disk full'))],
    ['the list update', () => jest.spyOn(List, 'findOneAndUpdate').mockRejectedValueOnce(new Error('disk full'))],
    ['the repeat record', () => jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'))],
  ])('%s fails and is undone: nothing is sent', async (_, fail) => {
    const t = await withList();
    fail();
    await patchList(t.tokens.owner, t.list.id, { name: 'X', clientMutationId: mid() }).expect(500);
    expect(await quiet(t.seen.member, 'list:updated')).toEqual([]);
    expect(await quiet(t.seen.owner, 'list:updated')).toEqual([]);
  });

  test('a failure while publishing never fails the request', async () => {
    const t = await withList();
    jest.spyOn(Board, 'findById').mockRejectedValueOnce(new Error('connection reset')); // the recipients' access check
    await patchList(t.tokens.owner, t.list.id, { name: 'Saved', clientMutationId: mid() }).expect(200);
    expect((await List.findOne({ clientId: t.list.id })).name).toBe('Saved');
  });
});
