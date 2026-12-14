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

// Ownership transfer and rename with transactions (Atlas is a replica set; here a one-node
// in-memory replica set): the three ownership records change in one transaction, nobody outside it
// ever sees them half-changed, a failure is rolled back by MongoDB with no manual undo, and
// simultaneous changes are decided inside the transaction.
const { Membership, MutationRecord, Notification, User, Workspace } = models;
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
jest.setTimeout(60_000);

let replSet;
let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_wstx_${seq}`; };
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

let colour = 0;
const person = (first) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}${colour}@team3.dev`,
  passwordHash, color: `var(--user-${(colour++ % 8) + 1})`, verified: true,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const authed = (call, token) => call.set('Authorization', `Bearer ${token}`);
const api = {
  rename: (token, name, currentName = 'Team 3') => authed(request(app).patch('/api/workspace'), token).send({ name, currentName }),
  transfer: (token, userId, clientMutationId = mid()) => authed(request(app).post('/api/workspace/owner'), token).send({ userId, clientMutationId }),
  role: (token, userId, role) => authed(request(app).patch(`/api/workspace/members/${userId}`), token).send({ role, clientMutationId: mid() }),
};
const id = (user) => String(user._id);

async function team() {
  const [owner, admin, admin2, member] = await Promise.all(['Tirth', 'Aadarsh', 'Manish', 'Mimansa'].map(person));
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [admin, 'admin'], [admin2, 'admin'], [member, 'member']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const people = { owner, admin, admin2, member };
  const tokens = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([k, u]) => [k, await signIn(u)])));
  return { ...people, workspace, tokens };
}
async function ownership(t) {
  const owners = (await Membership.find({ workspace: t.workspace._id, role: 'owner' })).map((m) => String(m.user));
  return { owners, workspaceOwner: String((await Workspace.findById(t.workspace._id)).owner) };
}

test('runs against a replica set, so the transaction path is the one tested', async () => {
  expect(await supportsTransactions()).toBe(true);
});

test('a transfer commits all three records together, and nobody outside it sees them half-changed', async () => {
  const t = await team();
  const seenMidway = [];
  const original = Membership.findOneAndUpdate.bind(Membership);
  // After step 2 (the owner is now an admin inside the transaction), read from outside it.
  jest.spyOn(Membership, 'findOneAndUpdate').mockImplementation(async (...args) => {
    const result = await original(...args);
    seenMidway.push(await ownership(t));
    return result;
  });
  await api.transfer(t.tokens.owner, id(t.admin)).expect(200);
  expect(seenMidway.length).toBeGreaterThanOrEqual(2);
  for (const seen of seenMidway) expect(seen).toEqual({ owners: [id(t.owner)], workspaceOwner: id(t.owner) });
  expect(await ownership(t)).toEqual({ owners: [id(t.admin)], workspaceOwner: id(t.admin) });
});

test('a failure after every step is rolled back by MongoDB, with no manual undo', async () => {
  const t = await team();
  const undoWrites = jest.spyOn(Membership, 'updateOne');
  jest.spyOn(Notification, 'create').mockRejectedValueOnce(new Error('database went away'));
  const clientMutationId = mid();
  expect((await api.transfer(t.tokens.owner, id(t.admin), clientMutationId)).status).toBe(500);
  expect(undoWrites).not.toHaveBeenCalled();
  expect(await ownership(t)).toEqual({ owners: [id(t.owner)], workspaceOwner: id(t.owner) });
  expect((await Membership.findOne({ user: t.admin._id })).role).toBe('admin');
  expect(await MutationRecord.countDocuments({ clientMutationId, body: { $ne: null } })).toBe(0);
  await api.transfer(t.tokens.owner, id(t.admin), clientMutationId).expect(200);
  expect(await ownership(t)).toEqual({ owners: [id(t.admin)], workspaceOwner: id(t.admin) });
});

test('two transfers at once: exactly one owner afterwards, the one the workspace names', async () => {
  const t = await team();
  const results = await Promise.all([api.transfer(t.tokens.owner, id(t.admin)), api.transfer(t.tokens.owner, id(t.admin2))]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const winner = results[0].status === 200 ? t.admin : t.admin2;
  expect(await ownership(t)).toEqual({ owners: [id(winner)], workspaceOwner: id(winner) });
});

test('a transfer and a demotion of its target at once: never two owners or none', async () => {
  const t = await team();
  const [transfer, demote] = await Promise.all([api.transfer(t.tokens.owner, id(t.admin)), api.role(t.tokens.owner, id(t.admin), 'member')]);
  const { owners, workspaceOwner } = await ownership(t);
  expect(owners).toHaveLength(1);
  expect(workspaceOwner).toBe(owners[0]);
  if (transfer.status === 200) {
    expect(owners).toEqual([id(t.admin)]);
    expect(demote.status).toBe(403); // the owner had become an admin, who may not change an admin's role
  } else {
    expect(owners).toEqual([id(t.owner)]);
    expect(demote.status).toBe(200);
    expect((await Membership.findOne({ user: t.admin._id })).role).toBe('member');
  }
});

// A transaction reads one snapshot, taken when it starts. A demotion committed after the first
// permission check but before the write is seen by the check inside the transaction, and nothing
// is written. (One committed while the transaction runs is ordered after the rename: the admin had
// the right at the moment of writing.)
test('a rename whose author lost the right after the first check writes nothing', async () => {
  const t = await team();
  const original = Workspace.findById.bind(Workspace);
  jest.spyOn(Workspace, 'findById').mockImplementationOnce((...args) => {
    const query = original(...args);
    return query.then(async (found) => {
      await mongoose.connection.collection('memberships').updateOne({ user: t.admin._id }, { $set: { role: 'member' } });
      return found;
    });
  });
  expect((await api.rename(t.tokens.admin, 'Too Late')).status).toBe(403);
  expect(await Workspace.findById(t.workspace._id).lean()).toMatchObject({ name: 'Team 3', badge: 'T3' });
});
