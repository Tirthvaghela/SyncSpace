import { jest } from '@jest/globals';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import * as models from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { CHANGED_MEANWHILE } from '../../src/services/memberService.js';
import { supportsTransactions } from '../../src/services/workspaceService.js';

// The member routes with transactions (Atlas is a replica set): a failed change is rolled back by
// MongoDB with no manual undo, and simultaneous changes are decided inside the transaction.
const { Board, Membership, MutationRecord, Notification, User, Workspace } = models;
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
jest.setTimeout(60_000);

let replSet;
let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_membertx_${seq}`; };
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

function pauseNext(target, method) {
  const original = target[method].bind(target);
  let release;
  let arrive;
  const gate = new Promise((resolve) => { release = resolve; });
  const reached = new Promise((resolve) => { arrive = resolve; });
  jest.spyOn(target, method).mockImplementationOnce(async (...args) => { arrive(); await gate; return original(...args); });
  return { reached, release };
}

async function team() {
  const people = await Promise.all(['Tirth', 'Aadarsh', 'Mimansa', 'Vera'].map((first, i) => User.create({
    name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
    passwordHash, color: `var(--user-${i + 1})`, verified: true,
  })));
  const [owner, admin, member, viewer] = people;
  const workspace = await Workspace.create({ name: 'Space', slug: 'team-3', badge: 'SP', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [admin, 'admin'], [member, 'member'], [viewer, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const board = await Board.create({ workspace: workspace._id, name: 'Sprint', viewers: [viewer._id] });
  const signIn = async (u) => (await request(app).post('/api/auth/login').send({ email: u.email, password: PASSWORD }).expect(200)).body.data.accessToken;
  const tokens = { owner: await signIn(owner), admin: await signIn(admin) };
  return { owner, admin, member, viewer, workspace, board, tokens };
}
const send = (call) => call.then((response) => response);
const role = (token, userId, value) => request(app).patch(`/api/workspace/members/${userId}`).set('Authorization', `Bearer ${token}`).send({ role: value, clientMutationId: mid() });
const remove = (token, userId) => request(app).delete(`/api/workspace/members/${userId}`).set('Authorization', `Bearer ${token}`).send({ clientMutationId: mid() });
const roleOf = async (t, user) => (await Membership.findOne({ workspace: t.workspace._id, user: user._id }))?.role ?? null;

test('this file runs with transactions, and each change is one', async () => {
  expect(await supportsTransactions()).toBe(true);
  const t = await team();
  const transaction = jest.spyOn(mongoose.connection, 'transaction');
  await role(t.tokens.owner, String(t.member._id), 'admin').expect(200);
  await remove(t.tokens.owner, String(t.viewer._id)).expect(200);
  expect(transaction).toHaveBeenCalledTimes(2);
});

test('a failed role change is rolled back with no manual undo, its notification included', async () => {
  const t = await team();
  jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
  const undo = jest.spyOn(Membership, 'updateOne');
  await role(t.tokens.owner, String(t.member._id), 'admin').expect(500);
  expect(undo).not.toHaveBeenCalled();
  expect(await roleOf(t, t.member)).toBe('member');
  expect(await Notification.countDocuments()).toBe(0);
});

test('a failed removal is rolled back with no manual undo: membership and shared boards intact', async () => {
  const t = await team();
  const before = await Membership.findOne({ user: t.viewer._id }).lean();
  jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
  const putBack = jest.spyOn(Membership.collection, 'insertMany');
  await remove(t.tokens.owner, String(t.viewer._id)).expect(500);
  expect(putBack).not.toHaveBeenCalled();
  expect(await Membership.findOne({ user: t.viewer._id }).lean()).toEqual(before);
  expect((await Board.findById(t.board._id)).viewers.map(String)).toEqual([String(t.viewer._id)]);
  expect(await Notification.countDocuments()).toBe(0);
});

test('two role changes at once: the one that writes second sees the committed change and gets 409', async () => {
  const t = await team();
  const first = pauseNext(Membership, 'findOneAndUpdate');
  const owner = send(role(t.tokens.owner, String(t.member._id), 'admin'));
  await first.reached;
  await role(t.tokens.admin, String(t.member._id), 'viewer').expect(200);
  first.release();
  expect((await owner).body).toEqual({ success: false, message: CHANGED_MEANWHILE });
  expect(await roleOf(t, t.member)).toBe('viewer');
  expect(await Notification.countDocuments()).toBe(1);
});

test('an admin demoted while removing someone: the transaction sees it and rolls the removal back', async () => {
  const t = await team();
  const removal = pauseNext(Membership, 'findOneAndDelete');
  const admin = send(remove(t.tokens.admin, String(t.member._id)));
  await removal.reached;
  await role(t.tokens.owner, String(t.admin._id), 'member').expect(200);
  removal.release();
  expect((await admin).status).toBe(403);
  expect(await roleOf(t, t.member)).toBe('member');
  expect(await Notification.countDocuments({ recipient: t.member._id })).toBe(0);
});
