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

// Atlas is a replica set, so in production the owners' notifications are written in one
// transaction. This file runs that path against a one-member in-memory replica set.
const { Membership, Notification, User, Workspace } = models;
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
jest.setTimeout(60_000);

let replSet;
let passwordHash;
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
  const [owner, coOwner, member] = await Promise.all(['Tirth', 'Ada', 'Mimansa'].map((first, i) => User.create({
    name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
    passwordHash, color: `var(--user-${i + 1})`, verified: true,
  })));
  const workspace = await Workspace.create({ name: 'Space', slug: 'team-3', badge: 'SP', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [coOwner, 'owner'], [member, 'member']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const token = (await request(app).post('/api/auth/login').send({ email: member.email, password: PASSWORD }).expect(200)).body.data.accessToken;
  return { token };
}
const ask = (token) => request(app).post('/api/access-requests').set('Authorization', `Bearer ${token}`).send({ page: 'Settings' });

test('the owners are notified in one transaction', async () => {
  expect(await supportsTransactions()).toBe(true);
  const t = await team();
  const transaction = jest.spyOn(mongoose.connection, 'transaction');
  await ask(t.token).expect(200);
  expect(transaction).toHaveBeenCalledTimes(1);
  expect(await Notification.countDocuments()).toBe(2);
});

test('a failure on the second owner rolls back the first, with no manual removal; a retry works', async () => {
  const t = await team();
  const create = Notification.create.bind(Notification);
  let calls = 0;
  jest.spyOn(Notification, 'create').mockImplementation(async (...args) => {
    calls += 1;
    if (calls === 2) throw new Error('disk full');
    return create(...args);
  });
  const deleteMany = jest.spyOn(Notification, 'deleteMany');
  await ask(t.token).expect(500);
  expect(deleteMany).not.toHaveBeenCalled();
  expect(await Notification.countDocuments()).toBe(0);
  jest.restoreAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  await ask(t.token).expect(200);
  expect(await Notification.countDocuments()).toBe(2);
});
