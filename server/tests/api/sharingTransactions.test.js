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

// Board sharing with transactions (Atlas is a replica set): a failed change is rolled back with no
// manual undo, and a share writes the Viewer's membership, so it and a role change or removal of
// that Viewer at the same moment are put one after the other: no entry outlives the Viewer.
const { Board, Membership, MutationRecord, Notification, User, Workspace } = models;
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
jest.setTimeout(60_000);

let replSet;
let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_sharetx_${seq}`; };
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
function countCalls(target, method) {
  const original = target[method].bind(target);
  const waiting = [];
  const counter = { calls: 0, atLeast: (n) => new Promise((resolve) => { waiting.push([n, resolve]); }) };
  jest.spyOn(target, method).mockImplementation((...args) => {
    counter.calls += 1;
    for (const [n, resolve] of waiting) if (counter.calls >= n) resolve();
    return original(...args);
  });
  return counter;
}

async function team() {
  const [owner, admin, viewer] = await Promise.all(['Tirth', 'Aadarsh', 'Vera'].map((first, i) => User.create({
    name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
    passwordHash, color: `var(--user-${i + 1})`, verified: true,
  })));
  const workspace = await Workspace.create({ name: 'Space', slug: 'team-3', badge: 'SP', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [admin, 'admin'], [viewer, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const board = await Board.create({ workspace: workspace._id, name: 'Sprint' });
  const signIn = async (u) => (await request(app).post('/api/auth/login').send({ email: u.email, password: PASSWORD }).expect(200)).body.data.accessToken;
  return { owner, admin, viewer, workspace, board, tokens: { owner: await signIn(owner), admin: await signIn(admin) } };
}
const send = (call) => call.then((response) => response);
const share = (token, t) => request(app).put(`/api/boards/${t.board._id}/viewers/${t.viewer._id}`).set('Authorization', `Bearer ${token}`).send({ clientMutationId: mid() });
const unshare = (token, t) => request(app).delete(`/api/boards/${t.board._id}/viewers/${t.viewer._id}`).set('Authorization', `Bearer ${token}`).send({ clientMutationId: mid() });
const removeViewer = (token, t) => request(app).delete(`/api/workspace/members/${t.viewer._id}`).set('Authorization', `Bearer ${token}`).send({ clientMutationId: mid() });
const roleViewer = (token, t, role) => request(app).patch(`/api/workspace/members/${t.viewer._id}`).set('Authorization', `Bearer ${token}`).send({ role, clientMutationId: mid() });
const viewersOf = async (t) => (await Board.findById(t.board._id)).viewers.map(String);

test('this file runs with transactions, and each change is one', async () => {
  expect(await supportsTransactions()).toBe(true);
  const t = await team();
  const transaction = jest.spyOn(mongoose.connection, 'transaction');
  await share(t.tokens.owner, t).expect(200);
  await unshare(t.tokens.owner, t).expect(200);
  expect(transaction).toHaveBeenCalledTimes(2);
});

test('a failed share and a failed revoke are rolled back with no manual undo', async () => {
  const t = await team();
  jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
  const undo = jest.spyOn(Board, 'updateOne');
  await share(t.tokens.owner, t).expect(500);
  expect(await viewersOf(t)).toEqual([]);
  await share(t.tokens.owner, t).expect(200);
  jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
  await unshare(t.tokens.owner, t).expect(500);
  expect(undo).not.toHaveBeenCalled();
  expect(await viewersOf(t)).toEqual([String(t.viewer._id)]);
  expect(await Notification.countDocuments()).toBe(1); // the successful share's only
});

test('a share and the Viewer\'s removal at the same moment: one waits for the other, and no entry outlives the Viewer', async () => {
  const t = await team();
  // The share has written the Viewer's membership (uncommitted) and waits before writing the board.
  const sharing = pauseNext(Board, 'findOneAndUpdate');
  const shared = send(share(t.tokens.owner, t));
  await sharing.reached;
  const deletes = countCalls(Membership, 'findOneAndDelete');
  const removing = send(removeViewer(t.tokens.admin, t));
  await deletes.atLeast(2); // its delete met the share's write, and it started again
  sharing.release();
  expect((await shared).status).toBe(200);
  expect((await removing).status).toBe(200);
  expect(await Membership.exists({ user: t.viewer._id })).toBeNull();
  expect(await viewersOf(t)).toEqual([]); // the removal ran second and took the board back
});

test('a share while the Viewer\'s role change is under way: the share waits, then sees a member and is refused (409)', async () => {
  const t = await team();
  // The role change has written the membership (uncommitted) and waits before its notification.
  const changing = pauseNext(Notification, 'create');
  const changed = send(roleViewer(t.tokens.owner, t, 'member'));
  await changing.reached;
  const touches = countCalls(Membership, 'findOneAndUpdate');
  const sharing = send(share(t.tokens.admin, t));
  await touches.atLeast(2); // the share's write met the role change's, and it started again
  changing.release();
  expect((await changed).status).toBe(200);
  expect((await sharing).body).toEqual({ success: false, message: "This person's role changed at the same moment. Try again." });
  expect((await Membership.findOne({ user: t.viewer._id })).role).toBe('member');
  expect(await viewersOf(t)).toEqual([]);
});
