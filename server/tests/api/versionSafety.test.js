import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, Membership, MutationRecord, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';

// The board version is never lowered when a change fails (standalone MongoDB, where failures
// are undone by hand). Each version is handed out at most once, so a client can never receive
// two different changes under the same number. Transaction rollback is covered in
// cardTransactions.test.js and boardTransactions.test.js.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(20_000);

let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

async function setup() {
  const owner = await User.create({ name: 'Tirth Test', firstName: 'Tirth', initials: 'TT', email: 'tirth@team3.dev', passwordHash, color: 'var(--user-1)', verified: true });
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  await Membership.create({ user: owner._id, workspace: workspace._id, role: 'owner' });
  await User.updateOne({ _id: owner._id }, { activeWorkspace: workspace._id });
  const token = (await request(app).post('/api/auth/login').send({ email: owner.email, password: PASSWORD }).expect(200)).body.data.accessToken;
  const auth = (call) => call.set('Authorization', `Bearer ${token}`);
  const board = (await auth(request(app).post('/api/boards')).send({ name: 'Sprint', template: 'sprint' }).expect(201)).body.data;
  const lists = (await auth(request(app).get(`/api/boards/${board.id}`))).body.data.lists;
  const add = (title) => auth(request(app).post(`/api/boards/${board.id}/cards`)).send({ listId: lists[1].id, title, position: 1, clientMutationId: mid() });
  return { auth, board, lists, add };
}
const versionOf = async (id) => (await Board.findById(id)).version;

describe('board versions after a failed change (no transactions)', () => {
  test('a change that fails between two successful ones never makes the later one reuse a version', async () => {
    const t = await setup();
    const start = await versionOf(t.board.id);
    // A raises the version, then waits just before finishing, then fails.
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let raised;
    const reachedEnd = new Promise((resolve) => { raised = resolve; });
    jest.spyOn(MutationRecord, 'updateOne').mockImplementationOnce(async () => { raised(); await gate; return { modifiedCount: 0 }; });
    const failing = t.add('A').then((response) => response); // supertest only sends once .then is called
    await reachedEnd;
    expect(await versionOf(t.board.id)).toBe(start + 1); // A holds start + 1

    const b = await t.add('B').expect(201); // B gets the next version while A is still running
    release();
    expect((await failing).status).toBe(500);
    const c = await t.add('C').expect(201);

    expect(b.body.data.version).toBe(start + 2);
    expect(c.body.data.version).toBe(start + 3); // never start + 2 again
    expect(await versionOf(t.board.id)).toBe(start + 3);
    expect((await Card.find().sort({ _id: 1 })).map((card) => card.title)).toEqual(['B', 'C']); // A was undone
  });

  test.each([
    ['add', async (t) => t.add('X')],
    ['edit', async (t) => {
      const card = (await t.add('Card').expect(201)).body.data.card;
      return () => t.auth(request(app).patch(`/api/cards/${card.id}`)).send({ changes: { title: 'Y' }, clientMutationId: mid() });
    }],
    ['move', async (t) => {
      const card = (await t.add('Card').expect(201)).body.data.card;
      return () => t.auth(request(app).patch(`/api/cards/${card.id}/move`)).send({ listId: t.lists[4].id, position: 1, clientMutationId: mid() });
    }],
    ['delete', async (t) => {
      const card = (await t.add('Card').expect(201)).body.data.card;
      return () => t.auth(request(app).delete(`/api/cards/${card.id}`)).send({ clientMutationId: mid() });
    }],
  ])('a failed %s keeps the version it raised, and the next success is one higher', async (name, prepare) => {
    const t = await setup();
    const prepared = name === 'add' ? null : await prepare(t);
    const before = await versionOf(t.board.id);
    jest.spyOn(MutationRecord, 'updateOne').mockResolvedValueOnce({ modifiedCount: 0 });
    const failed = name === 'add' ? await prepare(t) : await prepared();
    expect(failed.status).toBe(500);
    const after = await versionOf(t.board.id);
    expect(after).toBeGreaterThan(before); // never lower, never back where it was
    const next = await t.add('Next').expect(201);
    expect(next.body.data.version).toBe(after + 1);
  });

  test('a failed template apply keeps its version too', async () => {
    const t = await setup();
    const empty = (await t.auth(request(app).post('/api/boards')).send({ name: 'Empty', template: 'blank' }).expect(201)).body.data;
    jest.spyOn((await import('../../src/models/index.js')).List, 'insertMany').mockRejectedValueOnce(new Error('disk full'));
    expect((await t.auth(request(app).post(`/api/boards/${empty.id}/template`)).send({ template: 'sprint' })).status).toBe(500);
    expect(await versionOf(empty.id)).toBe(2);
  });

  test('successful responses keep their shape: { card, version } with the new board version', async () => {
    const t = await setup();
    const { body } = await t.add('Shape').expect(201);
    expect(Object.keys(body.data).sort()).toEqual(['card', 'version']);
    expect(body.data.version).toBe(await versionOf(t.board.id));
  });
});
