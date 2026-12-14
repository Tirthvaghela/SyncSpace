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

// Atlas is a replica set, so in production the three writes run in one transaction. This file
// runs them against a one-member in-memory replica set on this machine.
const { Membership, User, Workspace } = models;
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';

let replSet;
let user;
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
  user = await User.create({
    name: 'Nova Test', firstName: 'Nova', initials: 'NT', email: 'nova@team3.dev',
    passwordHash: await hashPassword(PASSWORD), color: 'var(--user-3)', verified: true,
  });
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

const create = (body) => request(app).post('/api/workspaces').set('Authorization', `Bearer ${token}`).send(body);
const counts = async () => ({ workspaces: await Workspace.countDocuments(), memberships: await Membership.countDocuments() });
const VALID = { name: 'Acme Design', slug: 'acme-design' };

describe('POST /api/workspaces with transactions', () => {
  test('detects that this database supports transactions, and uses one', async () => {
    expect(await supportsTransactions()).toBe(true);
    const transaction = jest.spyOn(mongoose.connection, 'transaction');
    const response = await create(VALID).expect(201);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(String((await User.findById(user._id)).activeWorkspace)).toBe(response.body.data.id);
    expect((await Membership.findOne({ workspace: response.body.data.id })).role).toBe('owner');
  });

  test('a failed membership write rolls the workspace back without any manual undo', async () => {
    jest.spyOn(Membership, 'create').mockRejectedValueOnce(new Error('disk full'));
    const deleteOne = jest.spyOn(Workspace, 'deleteOne');
    expect((await create(VALID)).body).toEqual({ success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(deleteOne).not.toHaveBeenCalled();
    expect(await counts()).toEqual({ workspaces: 0, memberships: 0 });
    expect((await User.findById(user._id)).activeWorkspace).toBeNull();
    await create(VALID).expect(201);
  });

  test('losing the race to another request rolls everything back and answers 409', async () => {
    const elsewhere = new mongoose.Types.ObjectId();
    const original = Membership.create.bind(Membership);
    jest.spyOn(Membership, 'create').mockImplementationOnce(async (...args) => {
      await User.collection.updateOne({ _id: user._id }, { $set: { activeWorkspace: elsewhere } }); // outside the transaction
      return original(...args);
    });
    const response = await create(VALID);
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ success: false, message: 'You already belong to a workspace.' });
    expect(await counts()).toEqual({ workspaces: 0, memberships: 0 });
    expect(String((await User.findById(user._id)).activeWorkspace)).toBe(String(elsewhere));
  });

  test('a URL clash inside the transaction is still a 409', async () => {
    const other = await User.create({ name: 'Tirth Test', firstName: 'Tirth', initials: 'TT', email: 'tirth@team3.dev', passwordHash: `$2b$12$${'a'.repeat(53)}`, color: 'var(--user-1)', verified: true });
    await Workspace.create({ name: 'Taken', slug: 'acme-design', badge: 'T', owner: other._id });
    expect((await create(VALID)).body).toEqual({ success: false, message: 'That URL is taken. Try another one.' });
    expect(await counts()).toEqual({ workspaces: 1, memberships: 0 });
  });
});
