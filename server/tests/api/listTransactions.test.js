import { jest } from '@jest/globals';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import * as models from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { supportsTransactions } from '../../src/services/workspaceService.js';
import { connected, join, pause, startRealtimeServer } from '../realtime/helpers.js';

// Atlas is a replica set, so in production adding a list runs in one transaction. This file
// runs it against a one-member in-memory replica set on this machine.
const { Board, List, Membership, MutationRecord, User, Workspace } = models;
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
jest.setTimeout(30_000);

let replSet;
let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_${seq}`; };
const newListId = () => { seq += 1; return `list_tx_${seq}`; };
beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const { hostname } = new URL(replSet.getUri());
  if (!['127.0.0.1', 'localhost'].includes(hostname)) throw new Error(`Refusing to test against ${hostname}`);
  await connectDatabase(replSet.getUri('syncspace-test'));
  await Promise.all(Object.values(models).map((model) => model.init()));
  passwordHash = await hashPassword(PASSWORD);
}, 180_000);
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
});
afterAll(async () => {
  await disconnectDatabase();
  await replSet?.stop();
});

async function team() {
  const [owner, admin] = await Promise.all(['Tirth', 'Aadarsh'].map((first, i) => User.create({
    name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
    passwordHash, color: `var(--user-${i + 1})`, verified: true,
  })));
  const workspace = await Workspace.create({ name: 'Space', slug: 'team-3', badge: 'SP', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [admin, 'admin']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const signIn = async (u) => (await request(app).post('/api/auth/login').send({ email: u.email, password: PASSWORD }).expect(200)).body.data.accessToken;
  const tokens = { owner: await signIn(owner), admin: await signIn(admin) };
  const board = (await request(app).post('/api/boards').set('Authorization', `Bearer ${tokens.owner}`).send({ name: 'Sprint', template: 'sprint' }).expect(201)).body.data;
  return { tokens, board };
}
const addList = (token, boardId, body) => request(app).post(`/api/boards/${boardId}/lists`).set('Authorization', `Bearer ${token}`).send(body);
const body = (overrides = {}) => ({ id: newListId(), name: 'QA', clientMutationId: mid(), ...overrides });
const boardVersion = async (id) => (await Board.findById(id)).version;
const userLists = (board) => List.find({ board: board.id, clientId: { $exists: true } });

describe('POST /api/boards/:id/lists with transactions', () => {
  test('detects transactions and adds the list in one', async () => {
    expect(await supportsTransactions()).toBe(true);
    const t = await team();
    const transaction = jest.spyOn(mongoose.connection, 'transaction');
    const { list, version } = (await addList(t.tokens.owner, t.board.id, body()).expect(200)).body.data;
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(list.position).toBe(6);
    expect(version).toBe(await boardVersion(t.board.id));
  });

  test.each([
    ['the list insert', () => jest.spyOn(List, 'create').mockRejectedValueOnce(new Error('disk full'))],
    ['the board version', () => jest.spyOn(Board, 'findOneAndUpdate').mockRejectedValueOnce(new Error('disk full'))],
    ['the repeat record', () => jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'))],
  ])('%s fails: everything rolls back with no manual undo, the version included; a retry works', async (_, fail) => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    const sent = body();
    fail();
    const deleteOne = jest.spyOn(List, 'deleteOne');
    await addList(t.tokens.owner, t.board.id, sent).expect(500);
    expect(deleteOne).not.toHaveBeenCalled();
    expect(await userLists(t.board)).toHaveLength(0);
    expect(await MutationRecord.exists({ clientMutationId: sent.clientMutationId })).toBeNull();
    expect(await boardVersion(t.board.id)).toBe(before);
    jest.restoreAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await addList(t.tokens.owner, t.board.id, sent).expect(200);
    expect(await userLists(t.board)).toHaveLength(1);
  });

  test('a transaction retried after a transient error still adds exactly one list', async () => {
    const t = await team();
    const create = List.create.bind(List);
    const transient = new mongoose.mongo.MongoServerError({ message: 'Write conflict during plan execution', code: 112, errorLabels: ['TransientTransactionError'] });
    const attempts = jest.spyOn(List, 'create').mockRejectedValueOnce(transient).mockImplementation((...args) => create(...args));
    await addList(t.tokens.owner, t.board.id, body()).expect(200);
    expect(attempts).toHaveBeenCalledTimes(2);
    expect(await userLists(t.board)).toHaveLength(1);
  });

  test('ten lists at once: ten positions and ten versions, all different', async () => {
    const t = await team();
    const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => addList(i % 2 ? t.tokens.admin : t.tokens.owner, t.board.id, body({ name: `L${i}` }))));
    expect(responses.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(responses.map((r) => r.body.data.list.position).sort((a, b) => a - b)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    const versions = responses.map((r) => r.body.data.version);
    expect(new Set(versions).size).toBe(10);
    expect(await boardVersion(t.board.id)).toBe(Math.max(...versions));
  });

  test('the same list id from two people at once: one 200, one 409, one list', async () => {
    const t = await team();
    for (let round = 0; round < 5; round += 1) {
      const id = newListId();
      const responses = await Promise.all([addList(t.tokens.owner, t.board.id, body({ id })), addList(t.tokens.admin, t.board.id, body({ id }))]);
      expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await List.countDocuments({ clientId: id })).toBe(1);
    }
  });

  test('the same request five times at once: one list, the same answer', async () => {
    const t = await team();
    const sent = body();
    const responses = await Promise.all(Array.from({ length: 5 }, () => addList(t.tokens.owner, t.board.id, sent)));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(new Set(responses.map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect(await userLists(t.board)).toHaveLength(1);
  });

  test('a rolled-back transaction sends no list:created; the committed retry sends exactly one', async () => {
    const t = await team();
    const rt = await startRealtimeServer();
    try {
      const socket = await connected(rt.connect({ token: t.tokens.admin }));
      await join(socket, { boardId: t.board.id });
      const events = [];
      socket.on('list:created', (payload) => events.push(payload));
      const sent = body();
      jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
      await addList(t.tokens.owner, t.board.id, sent).expect(500);
      await pause(600);
      expect(events).toEqual([]);
      const { version } = (await addList(t.tokens.owner, t.board.id, sent).expect(200)).body.data;
      const start = Date.now();
      while (!events.length && Date.now() - start < 3000) await pause(20);
      await pause(400);
      expect(events.map((e) => e.version)).toEqual([version]);
    } finally {
      await rt.stop();
    }
  });
});

const patchList = (token, id, sent) => request(app).patch(`/api/lists/${id}`).set('Authorization', `Bearer ${token}`).send(sent);
async function withList() {
  const t = await team();
  const { list } = (await addList(t.tokens.owner, t.board.id, body({ id: 'list_tx_qa', name: 'QA' })).expect(200)).body.data;
  return { ...t, list };
}

describe('PATCH /api/lists/:id with transactions', () => {
  test('runs in one transaction', async () => {
    const t = await withList();
    const transaction = jest.spyOn(mongoose.connection, 'transaction');
    const { list, version } = (await patchList(t.tokens.owner, t.list.id, { name: 'Renamed', archived: true, clientMutationId: mid() }).expect(200)).body.data;
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(list).toMatchObject({ name: 'Renamed', archived: true });
    expect(version).toBe(await boardVersion(t.board.id));
  });

  test.each([
    ['the board version', () => jest.spyOn(Board, 'findOneAndUpdate').mockRejectedValueOnce(new Error('disk full'))],
    ['the list update', () => jest.spyOn(List, 'findOneAndUpdate').mockRejectedValueOnce(new Error('disk full'))],
    ['the repeat record', () => jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'))],
  ])('%s fails: everything rolls back with no manual undo, the version included; a retry works', async (_, fail) => {
    const t = await withList();
    const before = await boardVersion(t.board.id);
    const sent = { name: 'Renamed', archived: true, clientMutationId: mid() };
    fail();
    const undo = jest.spyOn(List, 'updateOne');
    await patchList(t.tokens.owner, t.list.id, sent).expect(500);
    expect(undo).not.toHaveBeenCalled();
    expect(await List.findOne({ clientId: t.list.id })).toMatchObject({ name: 'QA', archived: false, __v: 0 });
    expect(await boardVersion(t.board.id)).toBe(before);
    expect(await MutationRecord.exists({ clientMutationId: sent.clientMutationId })).toBeNull();
    jest.restoreAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await patchList(t.tokens.owner, t.list.id, sent).expect(200);
    expect(await List.findOne({ clientId: t.list.id })).toMatchObject({ name: 'Renamed', archived: true, __v: 1 });
  });

  test('a transaction retried after a transient error applies the change once', async () => {
    const t = await withList();
    const before = await boardVersion(t.board.id);
    const update = List.findOneAndUpdate.bind(List);
    const transient = new mongoose.mongo.MongoServerError({ message: 'Write conflict during plan execution', code: 112, errorLabels: ['TransientTransactionError'] });
    const attempts = jest.spyOn(List, 'findOneAndUpdate').mockRejectedValueOnce(transient).mockImplementation((...args) => update(...args));
    await patchList(t.tokens.owner, t.list.id, { name: 'Once', clientMutationId: mid() }).expect(200);
    expect(attempts).toHaveBeenCalledTimes(2);
    expect(await List.findOne({ clientId: t.list.id })).toMatchObject({ name: 'Once', __v: 1 });
    expect(await boardVersion(t.board.id)).toBe(before + 1);
  });

  test('ten different changes at once: ten consecutive versions, each applied once', async () => {
    const t = await withList();
    const before = await boardVersion(t.board.id);
    const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => patchList(i % 2 ? t.tokens.admin : t.tokens.owner, t.list.id, { name: `N${i}`, clientMutationId: mid() })));
    expect(responses.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(responses.map((r) => r.body.data.version).sort((a, b) => a - b)).toEqual(Array.from({ length: 10 }, (_, i) => before + 1 + i));
    expect((await List.findOne({ clientId: t.list.id })).__v).toBe(10);
  });

  test('the same request five times at once: applied once, one version step', async () => {
    const t = await withList();
    const before = await boardVersion(t.board.id);
    const sent = { archived: true, clientMutationId: mid() };
    const responses = await Promise.all(Array.from({ length: 5 }, () => patchList(t.tokens.owner, t.list.id, sent)));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(new Set(responses.map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect(await boardVersion(t.board.id)).toBe(before + 1);
    expect((await List.findOne({ clientId: t.list.id })).__v).toBe(1);
  });

  test('a rolled-back update sends no list:updated; the committed retry sends exactly one', async () => {
    const t = await withList();
    const rt = await startRealtimeServer();
    try {
      const socket = await connected(rt.connect({ token: t.tokens.admin }));
      await join(socket, { boardId: t.board.id });
      const events = [];
      socket.on('list:updated', (payload) => events.push(payload));
      const sent = { name: 'Renamed', clientMutationId: mid() };
      jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
      await patchList(t.tokens.owner, t.list.id, sent).expect(500);
      await pause(600);
      expect(events).toEqual([]);
      const { version } = (await patchList(t.tokens.owner, t.list.id, sent).expect(200)).body.data;
      const start = Date.now();
      while (!events.length && Date.now() - start < 3000) await pause(20);
      await pause(400);
      expect(events.map((e) => [e.version, e.list.name])).toEqual([[version, 'Renamed']]);
    } finally {
      await rt.stop();
    }
  });
});
