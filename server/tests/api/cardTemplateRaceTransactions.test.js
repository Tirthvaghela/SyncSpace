import { jest } from '@jest/globals';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import app from '../../src/app.js';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import * as models from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { supportsTransactions } from '../../src/services/workspaceService.js';

// The same race as cardTemplateRace.test.js, with transactions (Atlas is a replica set). The
// board version is the point where the two requests meet: a transaction whose version write
// conflicts with the other is retried by MongoDB from the start, and its list check with it.
// Interleavings are forced with barriers, never with timing.
const { ActivityLog, Board, Card, Counter, List, Membership, MutationRecord, User, Workspace } = models;
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
jest.setTimeout(60_000);

const LIST_GONE = { success: false, message: 'That list no longer exists.' };
const HAS_CARDS = { success: false, message: 'This board already has cards.' };

let replSet;
let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_racetx_${seq}`; };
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

// Pauses the next call of target[method] once, until release(); `reached` says it was called.
function pauseNext(target, method) {
  const original = target[method].bind(target);
  let release;
  let arrive;
  const gate = new Promise((resolve) => { release = resolve; });
  const reached = new Promise((resolve) => { arrive = resolve; });
  jest.spyOn(target, method).mockImplementationOnce(async (...args) => { arrive(); await gate; return original(...args); });
  return { reached, release };
}
// Counts calls of target[method] without changing them; `atLeast(n)` resolves on the n-th call.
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
  const lists = await List.find({ board: board.id }).sort({ position: 1 }).lean();
  return { token, board, lists };
}
const send = (call) => call.then((response) => response); // supertest sends only once awaited
const addCard = (t, listId, clientMutationId = mid()) => request(app).post(`/api/boards/${t.board.id}/cards`)
  .set('Authorization', `Bearer ${t.token}`).send({ listId, title: 'Racing card', position: 1, clientMutationId });
const applyTemplate = (t) => request(app).post(`/api/boards/${t.board.id}/template`)
  .set('Authorization', `Bearer ${t.token}`).send({ template: 'bugs' });
const version = async (t) => (await Board.findById(t.board.id)).version;
const listNames = async (t) => (await List.find({ board: t.board.id }).sort({ position: 1 }).lean()).map((l) => l.name);
async function orphans() {
  const lists = new Map((await List.find({}, { board: 1 }).lean()).map((l) => [String(l._id), String(l.board)]));
  return (await Card.find({}, { list: 1, board: 1 }).lean()).filter((c) => lists.get(String(c.list)) !== String(c.board));
}

test('this file runs with transactions', async () => {
  expect(await supportsTransactions()).toBe(true);
});

test('the template commits between the card\'s first list check and its transaction: the check inside the transaction refuses it (400), nothing kept', async () => {
  const t = await team();
  const v = await version(t);
  const card = pauseNext(Counter, 'next');
  const adding = send(addCard(t, String(t.lists[1]._id)));
  await card.reached;
  await send(applyTemplate(t)).then((r) => expect(r.status).toBe(200));
  card.release();
  expect((await adding).body).toEqual(LIST_GONE);
  expect(await orphans()).toEqual([]);
  expect(await Card.countDocuments()).toBe(0);
  expect(await ActivityLog.countDocuments()).toBe(0);
  expect(await version(t)).toBe(v + 1); // only the template's: the card's transaction rolled back
});

test('the template commits while the card\'s transaction is under way: the version write conflicts, the transaction runs again, and the fresh list check refuses it', async () => {
  const t = await team();
  const v = await version(t);
  const creates = countCalls(Card, 'create');
  // Inside the card's transaction: the card is written (uncommitted), the version not yet.
  const card = pauseNext(ActivityLog, 'insertMany');
  const adding = send(addCard(t, String(t.lists[1]._id)));
  await card.reached;
  // The template cannot see the uncommitted card, and commits.
  expect((await send(applyTemplate(t))).status).toBe(200);
  card.release();
  expect((await adding).body).toEqual(LIST_GONE);
  expect(creates.calls).toBeGreaterThanOrEqual(2); // the whole step ran again after the conflict
  expect(await orphans()).toEqual([]);
  expect(await Card.countDocuments()).toBe(0);
  expect(await ActivityLog.countDocuments()).toBe(0);
  expect(await listNames(t)).toEqual(['New', 'Confirmed', 'Fixing', 'Verified']);
  expect(await version(t)).toBe(v + 1);
});

test('the template holds the board version while the card tries: the card retries until the template commits, then sees its list gone', async () => {
  const t = await team();
  const v = await version(t);
  // The template has raised the version (uncommitted) and checked for cards; it waits before deleting.
  const template = pauseNext(List, 'deleteMany');
  const applying = send(applyTemplate(t));
  await template.reached;
  const creates = countCalls(Card, 'create');
  const adding = send(addCard(t, String(t.lists[1]._id)));
  await creates.atLeast(2); // its version write conflicted at least once, and it started again
  template.release();
  expect((await applying).status).toBe(200);
  expect((await adding).body).toEqual(LIST_GONE);
  expect(await orphans()).toEqual([]);
  expect(await Card.countDocuments()).toBe(0);
  expect(await version(t)).toBe(v + 1);
});

test('the card holds the board version while the template tries: the card commits, then the template sees it and is refused (409)', async () => {
  const t = await team();
  const v = await version(t);
  const before = await List.find({ board: t.board.id }).sort({ position: 1 }).lean();
  // The card has written itself, raised the version and checked its list (all uncommitted).
  const card = pauseNext(MutationRecord, 'updateOne');
  const adding = send(addCard(t, String(t.lists[1]._id)));
  await card.reached;
  const versions = countCalls(Board, 'findOneAndUpdate');
  const applying = send(applyTemplate(t));
  await versions.atLeast(2); // the template's version write conflicted, and it started again
  card.release();
  const added = await adding;
  expect(added.status).toBe(201);
  expect((await applying).body).toEqual(HAS_CARDS);
  expect(await orphans()).toEqual([]);
  expect(await List.find({ board: t.board.id }).sort({ position: 1 }).lean()).toEqual(before);
  expect(added.body.data.version).toBe(v + 1);
  expect(await version(t)).toBe(v + 1); // the refused template rolled its version back
});

test('after the race, the same request is checked afresh and a card on a new list works', async () => {
  const t = await team();
  const card = pauseNext(Counter, 'next');
  const clientMutationId = mid();
  const adding = send(addCard(t, String(t.lists[1]._id), clientMutationId));
  await card.reached;
  expect((await send(applyTemplate(t))).status).toBe(200);
  card.release();
  expect((await adding).status).toBe(400);
  expect((await addCard(t, String(t.lists[1]._id), clientMutationId).expect(400)).body).toEqual(LIST_GONE);
  const fresh = await List.findOne({ board: t.board.id, name: 'New' });
  const again = mid();
  const first = (await addCard(t, String(fresh._id), again).expect(201)).body;
  expect((await addCard(t, String(fresh._id), again).expect(201)).body).toEqual(first);
  expect(await Card.countDocuments()).toBe(1);
  expect(await orphans()).toEqual([]);
});
