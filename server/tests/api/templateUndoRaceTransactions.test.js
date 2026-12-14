import { jest } from '@jest/globals';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import app from '../../src/app.js';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import * as models from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { supportsTransactions } from '../../src/services/workspaceService.js';

// The same race as templateUndoRace.test.js, with transactions (Atlas is a replica set). There a
// failed template is rolled back by MongoDB, with no manual undo, and a list added at the same
// moment waits behind the template's board version write. Barriers, not timing.
const { Board, List, Membership, User, Workspace } = models;
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
jest.setTimeout(60_000);

let replSet;
let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_undotx_${seq}`; };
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

function pauseNext(target, method, { fail } = {}) {
  const original = target[method].bind(target);
  let release;
  let arrive;
  const gate = new Promise((resolve) => { release = resolve; });
  const reached = new Promise((resolve) => { arrive = resolve; });
  jest.spyOn(target, method).mockImplementationOnce(async (docs, ...rest) => {
    arrive();
    await gate;
    if (fail === undefined) return original(docs, ...rest);
    if (fail > 0) await original(docs.slice(0, fail), ...rest);
    throw new Error('connection reset at 10.0.0.5');
  });
  return { reached, release };
}
// Counts calls without changing them; `atLeast(n)` resolves on the n-th call.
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
  const owner = await User.create({
    name: 'Tirth Test', firstName: 'Tirth', initials: 'TT', email: 'tirth@team3.dev', passwordHash, color: 'var(--user-1)', verified: true,
  });
  const workspace = await Workspace.create({ name: 'Space', slug: 'team-3', badge: 'SP', owner: owner._id });
  await Membership.create({ user: owner._id, workspace: workspace._id, role: 'owner' });
  await User.updateOne({ _id: owner._id }, { activeWorkspace: workspace._id });
  const token = (await request(app).post('/api/auth/login').send({ email: owner.email, password: PASSWORD }).expect(200)).body.data.accessToken;
  const board = (await request(app).post('/api/boards').set('Authorization', `Bearer ${token}`).send({ name: 'Sprint', template: 'sprint' }).expect(201)).body.data;
  const t = { token, board };
  t.before = await lists(t);
  return t;
}
const send = (call) => call.then((response) => response);
const applyTemplate = (t) => request(app).post(`/api/boards/${t.board.id}/template`).set('Authorization', `Bearer ${t.token}`).send({ template: 'bugs' });
const addList = (t, body) => request(app).post(`/api/boards/${t.board.id}/lists`).set('Authorization', `Bearer ${t.token}`).send(body);
async function lists(t) { return List.find({ board: t.board.id }).sort({ position: 1, _id: 1 }).lean(); }
const version = async (t) => (await Board.findById(t.board.id)).version;
const distinctPositions = async (t) => {
  const positions = (await lists(t)).map((l) => l.position);
  return new Set(positions).size === positions.length;
};

test('this file runs with transactions', async () => {
  expect(await supportsTransactions()).toBe(true);
});

test('a failed template is rolled back by the transaction alone: no manual undo, old lists exactly, version unchanged', async () => {
  const t = await team();
  const v = await version(t);
  const write = pauseNext(List, 'insertMany', { fail: 2 });
  const applying = send(applyTemplate(t));
  await write.reached;
  const deletes = jest.spyOn(List, 'deleteMany');
  write.release();
  expect((await applying).status).toBe(500);
  expect(deletes).not.toHaveBeenCalled(); // the undo never ran
  expect(await lists(t)).toEqual(t.before);
  expect(await version(t)).toBe(v);
});

test('a list added while a template runs waits for it; if the template fails, the list is added to the old lists', async () => {
  const t = await team();
  const v = await version(t);
  const write = pauseNext(List, 'insertMany', { fail: 2 }); // inside the template's transaction
  const applying = send(applyTemplate(t));
  await write.reached;
  const creates = countCalls(List, 'create');
  const adding = send(addList(t, { id: 'list_concurrent', name: 'Blocked', clientMutationId: mid() }));
  await creates.atLeast(2); // its version write met the template's, and it started again
  write.release();
  expect((await applying).status).toBe(500);
  const added = await adding;
  expect(added.status).toBe(200);
  const after = await lists(t);
  expect(after.filter((l) => l.clientId !== 'list_concurrent')).toEqual(t.before);
  expect(after.find((l) => l.clientId === 'list_concurrent')).toMatchObject({ name: 'Blocked', position: 6 });
  expect(await distinctPositions(t)).toBe(true);
  expect(added.body.data.version).toBe(v + 1);
  expect(await version(t)).toBe(v + 1);
});

test('if the template succeeds, the list added at the same moment comes after it and stays', async () => {
  const t = await team();
  const v = await version(t);
  const write = pauseNext(List, 'insertMany');
  const applying = send(applyTemplate(t));
  await write.reached;
  const creates = countCalls(List, 'create');
  const adding = send(addList(t, { id: 'list_concurrent', name: 'Blocked', clientMutationId: mid() }));
  await creates.atLeast(2);
  write.release();
  expect((await applying).status).toBe(200);
  expect((await adding).status).toBe(200);
  expect((await lists(t)).map((l) => [l.name, l.position])).toEqual([['New', 1], ['Confirmed', 2], ['Fixing', 3], ['Verified', 4], ['Blocked', 6]]);
  expect(await distinctPositions(t)).toBe(true);
  expect(await version(t)).toBe(v + 2);
});
