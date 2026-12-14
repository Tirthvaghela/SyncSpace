import { jest } from '@jest/globals';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import * as models from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';

// Atlas is a replica set, so in production the board, its lists and the repeat record are
// written in one transaction. This file uses a one-member in-memory replica set.
const { Board, List, Membership, MutationRecord, User, Workspace } = models;
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';

let replSet;
let token;
beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const { hostname } = new URL(replSet.getUri());
  if (!['127.0.0.1', 'localhost'].includes(hostname)) throw new Error(`Refusing to test against ${hostname}`);
  await connectDatabase(replSet.getUri('syncspace-test'));
  await Promise.all(Object.values(models).map((model) => model.init()));
}, 180_000);
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  const user = await User.create({
    name: 'Nova Test', firstName: 'Nova', initials: 'NT', email: 'nova@team3.dev',
    passwordHash: await hashPassword(PASSWORD), color: 'var(--user-3)', verified: true,
  });
  const workspace = await Workspace.create({ name: 'Space', slug: 'space', badge: 'SP', owner: user._id });
  await Membership.create({ user: user._id, workspace: workspace._id, role: 'owner' });
  await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  token = (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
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

const create = (body) => request(app).post('/api/boards').set('Authorization', `Bearer ${token}`).send(body);
const counts = async () => ({ boards: await Board.countDocuments(), lists: await List.countDocuments(), records: await MutationRecord.countDocuments() });
const SPRINT = { name: 'First board', template: 'sprint' };

describe('POST /api/boards with transactions', () => {
  test('writes the board and its lists in one transaction', async () => {
    const transaction = jest.spyOn(mongoose.connection, 'transaction');
    const { body } = await create(SPRINT).expect(201);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect((await List.find({ board: body.data.id }).sort({ position: 1 })).map((l) => l.name)).toEqual(['Backlog', 'To do', 'In progress', 'Review', 'Done']);
  });

  test('a failed list write rolls the board back without any manual undo', async () => {
    jest.spyOn(List, 'insertMany').mockRejectedValueOnce(new Error('disk full'));
    const deleteOne = jest.spyOn(Board, 'deleteOne');
    expect((await create(SPRINT)).body).toEqual({ success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(deleteOne).not.toHaveBeenCalled();
    expect(await counts()).toEqual({ boards: 0, lists: 0, records: 0 });
    await create(SPRINT).expect(201);
  });

  test('lists written before a failure are rolled back too', async () => {
    const original = List.insertMany.bind(List);
    jest.spyOn(List, 'insertMany').mockImplementationOnce(async (docs, options) => {
      await original(docs.slice(0, 2), options);
      throw new Error('connection reset');
    });
    expect((await create(SPRINT)).status).toBe(500);
    expect(await counts()).toEqual({ boards: 0, lists: 0, records: 0 });
  });

  test('concurrent identical requests still make one board', async () => {
    const responses = await Promise.all([create(SPRINT), create(SPRINT), create(SPRINT)]);
    expect(new Set(responses.map((r) => r.body.data.id)).size).toBe(1);
    expect(await counts()).toEqual({ boards: 1, lists: 5, records: 1 });
  });
});

describe('POST /api/boards/:id/template with transactions', () => {
  const apply = (id, body) => request(app).post(`/api/boards/${id}/template`).set('Authorization', `Bearer ${token}`).send(body);
  const names = async (id) => (await List.find({ board: id }).sort({ position: 1 })).map((l) => l.name);

  test('replaces the lists in one transaction', async () => {
    const { body } = await create({ name: 'Roadmap', template: 'blank' }).expect(201);
    const transaction = jest.spyOn(mongoose.connection, 'transaction');
    await apply(body.data.id, { template: 'bugs' }).expect(200);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(await names(body.data.id)).toEqual(['New', 'Confirmed', 'Fixing', 'Verified']);
    expect((await Board.findById(body.data.id)).version).toBe(2);
  });

  test('a failure half way rolls everything back without any manual undo', async () => {
    const { body } = await create({ name: 'Roadmap', template: 'blank' }).expect(201);
    const before = await List.find({ board: body.data.id }).sort({ position: 1 }).lean();
    const original = List.insertMany.bind(List);
    jest.spyOn(List, 'insertMany').mockImplementationOnce(async (docs, options) => {
      await original(docs.slice(0, 2), options);
      throw new Error('connection reset');
    });
    const putBack = jest.spyOn(List.collection, 'insertMany');
    expect((await apply(body.data.id, { template: 'sprint' })).status).toBe(500);
    // The only raw insert is the half-written one; the old lists are never re-inserted by hand.
    const oldIds = new Set(before.map((l) => String(l._id)));
    expect(putBack.mock.calls.flatMap(([docs]) => docs).some((d) => oldIds.has(String(d._id)))).toBe(false);
    expect(await List.find({ board: body.data.id }).sort({ position: 1 }).lean()).toEqual(before);
    expect((await Board.findById(body.data.id)).version).toBe(1);
  });
});
