import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, Comment, List, Membership, MutationRecord, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { BOARD_TEMPLATES, starterLists } from '../../src/services/boardTemplates.js';
import { readToday, REPEAT_WINDOW_MS } from '../../src/services/boardService.js';
import { REPEAT_WAIT_MS } from '../../src/services/mutationRecords.js';
import { useTestDatabase } from '../setup/database.js';

// The in-memory server is standalone, so these tests cover the path without transactions:
// a failed step is undone by hand. boardTransactions.test.js covers the other path.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();

const NO_PERMISSION = { success: false, message: "You don't have permission to do that." };
const NO_WORKSPACE = { success: false, message: 'Join a workspace first.' };
const NOT_FOUND = { success: false, message: 'This board does not exist or was removed.' };
const HIDDEN = { success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) };
const BOARD_KEYS = ['endDate', 'id', 'name', 'sharedWithGuests', 'startDate', 'version', 'workspaceId'];
const PRIVATE = /_id|__v|viewers|passwordHash|tokenHash|createdAt|updatedAt|clientMutationId|requestHash/;
const SPRINT = { name: 'First board', template: 'sprint' };

// The exact lists the frontend mock makes (client/src/mocks/handlers/boards.js).
const EXPECTED = {
  sprint: [['Backlog', null], ['To do', null], ['In progress', 'progress'], ['Review', 'review'], ['Done', 'done']],
  bugs: [['New', null], ['Confirmed', null], ['Fixing', 'progress'], ['Verified', 'done']],
  content: [['Ideas', null], ['Drafting', 'progress'], ['Editing', 'review'], ['Scheduled', 'done']],
  blank: [['List 1', null], ['List 2', null], ['List 3', null]],
};

let passwordHash;
let errors;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  errors = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

const person = (first, n, extra = {}) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
  passwordHash, color: `var(--user-${n})`, verified: true, ...extra,
});
async function signIn(user) {
  const response = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);
  return response.body.data.accessToken;
}
async function workspaceOf(owner, slug, others = []) {
  const workspace = await Workspace.create({ name: `Space ${slug}`, slug, badge: 'SP', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], ...others]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  return workspace;
}
async function team() {
  const [owner, admin, member, viewer] = await Promise.all([person('Tirth', 1), person('Aadarsh', 2), person('Mimansa', 3), person('Priyanka', 4)]);
  const workspace = await workspaceOf(owner, 'team-3', [[admin, 'admin'], [member, 'member'], [viewer, 'viewer']]);
  return { owner, admin, member, viewer, workspace };
}
const auth = (call, token) => (token ? call.set('Authorization', `Bearer ${token}`) : call);
const create = (token, body) => auth(request(app).post('/api/boards'), token).send(body);
const list = (token) => auth(request(app).get('/api/boards'), token);
const open = (token, id) => auth(request(app).get(`/api/boards/${id}`), token);
const counts = async () => ({ boards: await Board.countDocuments(), lists: await List.countDocuments(), records: await MutationRecord.countDocuments() });
const listsOf = async (id) => (await List.find({ board: id }).sort({ position: 1 })).map((l) => [l.name, l.stage, l.position]);

describe('POST /api/boards: creating', () => {
  test('creates the board in the active workspace and answers 201 with only the public fields', async () => {
    const { owner, workspace } = await team();
    const response = await create(await signIn(owner), SPRINT);
    expect(response.status).toBe(201);
    const saved = await Board.findOne();
    expect(response.body).toEqual({
      success: true,
      message: 'Board created',
      data: { id: String(saved._id), workspaceId: String(workspace._id), name: 'First board', startDate: null, endDate: null, version: 1, sharedWithGuests: false },
    });
    expect(Object.keys(response.body.data).sort()).toEqual(BOARD_KEYS);
    expect(JSON.stringify(response.body)).not.toMatch(PRIVATE);
    expect(String(saved.workspace)).toBe(String(workspace._id));
    expect(saved.viewers).toEqual([]);
  });

  test.each(Object.keys(EXPECTED))('the %s template makes its starter lists, in order, and no cards', async (template) => {
    const { member } = await team();
    const { body } = await create(await signIn(member), { name: `Board ${template}`, template }).expect(201);
    expect(await listsOf(body.data.id)).toEqual(EXPECTED[template].map(([name, stage], i) => [name, stage, i + 1]));
    expect(await Card.countDocuments()).toBe(0);
  });

  test('knows exactly the four frontend templates', () => {
    expect(Object.keys(BOARD_TEMPLATES)).toEqual(['sprint', 'bugs', 'content', 'blank']);
    for (const template of Object.keys(EXPECTED)) {
      expect(starterLists(template).map(({ name, stage }) => [name, stage])).toEqual(EXPECTED[template]);
    }
  });

  test('normalizes the name', async () => {
    const { owner } = await team();
    const { body } = await create(await signIn(owner), { name: '  Sprint \t 5  ', template: 'sprint' }).expect(201);
    expect(body.data.name).toBe('Sprint 5');
  });

  test('owners, admins and members may create boards', async () => {
    const { owner, admin, member } = await team();
    for (const [user, i] of [[owner, 1], [admin, 2], [member, 3]]) {
      await create(await signIn(user), { name: `Board ${i}`, template: 'blank' }).expect(201);
    }
    expect(await Board.countDocuments()).toBe(3);
  });

  test('ignores workspace, creator and board fields in the body', async () => {
    const { owner, workspace } = await team();
    const stranger = await person('Stranger', 6);
    const other = await workspaceOf(stranger, 'other');
    const { body } = await create(await signIn(owner), {
      ...SPRINT, workspace: String(other._id), workspaceId: String(other._id), creator: String(stranger._id), owner: String(stranger._id),
      viewers: [String(stranger._id)], version: 99, startDate: '2026-01-01', sharedWithGuests: true, lists: [{ name: 'Injected' }], id: String(new mongoose.Types.ObjectId()),
    }).expect(201);
    expect(body.data).toMatchObject({ workspaceId: String(workspace._id), version: 1, startDate: null, sharedWithGuests: false });
    const saved = await Board.findById(body.data.id);
    expect(String(saved.workspace)).toBe(String(workspace._id));
    expect(saved.viewers).toEqual([]);
    expect((await listsOf(saved._id)).map(([name]) => name)).toEqual(BOARD_TEMPLATES.sprint);
    expect(await Board.countDocuments({ workspace: other._id })).toBe(0);
  });
});

describe('POST /api/boards: who may create', () => {
  test('refuses a request without a valid access token', async () => {
    for (const token of [null, 'not.a.jwt']) {
      const response = await create(token, SPRINT);
      expect(response.status).toBe(401);
      expect(response.body).toEqual({ success: false, message: 'Your session has ended. Log in again.' });
    }
    expect(await counts()).toEqual({ boards: 0, lists: 0, records: 0 });
  });

  test('refuses an unverified account', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    await User.updateOne({ _id: owner._id }, { verified: false });
    const response = await create(token, SPRINT);
    expect(response.status).toBe(403);
    expect(response.body).toEqual({ success: false, message: 'Verify your email before continuing.', data: { unverified: true } });
    expect(await counts()).toEqual({ boards: 0, lists: 0, records: 0 });
  });

  test('refuses a viewer, as the frontend does', async () => {
    const { viewer } = await team();
    const response = await create(await signIn(viewer), SPRINT);
    expect(response.status).toBe(403);
    expect(response.body).toEqual(NO_PERMISSION);
    expect(await counts()).toEqual({ boards: 0, lists: 0, records: 0 });
  });

  test('refuses someone without an active workspace, removed from it, or whose workspace is gone', async () => {
    const { owner, member, workspace } = await team();
    const loner = await person('Lone', 5);
    expect((await create(await signIn(loner), SPRINT)).body).toEqual(NO_WORKSPACE);
    await Membership.deleteOne({ user: member._id });
    expect((await create(await signIn(member), SPRINT)).body).toEqual(NO_WORKSPACE);
    await Workspace.deleteOne({ _id: workspace._id });
    expect((await create(await signIn(owner), SPRINT)).body).toEqual(NO_WORKSPACE);
    expect(await counts()).toEqual({ boards: 0, lists: 0, records: 0 });
  });

  test('an owner elsewhere cannot use that role while their active workspace is one where they are a viewer', async () => {
    const { viewer } = await team();
    const side = await Workspace.create({ name: 'Side', slug: 'side', badge: 'SI', owner: viewer._id });
    await Membership.create({ user: viewer._id, workspace: side._id, role: 'owner' });
    expect((await create(await signIn(viewer), { ...SPRINT, workspaceId: String(side._id) })).body).toEqual(NO_PERMISSION);
    expect(await Board.countDocuments()).toBe(0);
  });
});

describe('POST /api/boards: invalid input', () => {
  test.each([
    [{ template: 'sprint' }, 'Name your board.'],
    [{ name: '', template: 'sprint' }, 'Name your board.'],
    [{ name: '   ', template: 'sprint' }, 'Name your board.'],
    [{ name: 'a'.repeat(81), template: 'sprint' }, 'Use up to 80 characters for the board name.'],
    [{ name: 'Bell\u0007', template: 'sprint' }, 'Use letters, numbers and punctuation in the board name.'],
    [{ name: { $gt: '' }, template: 'sprint' }, 'Check the form and try again.'],
    [{ name: 42, template: 'sprint' }, 'Check the form and try again.'],
    ...[undefined, null, '', 'Sprint', 'SPRINT', 'kanban', 'scrum', '__proto__', 'constructor', 'hasOwnProperty', ['sprint'], { sprint: 1 }, 1].map((template) => [
      { name: 'Board', template }, 'Pick a template: sprint, bugs, content, blank.',
    ]),
  ])('refuses %j with 400, and creates nothing', async (body, message) => {
    const { owner } = await team();
    const response = await create(await signIn(owner), body);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ success: false, message });
    expect(await counts()).toEqual({ boards: 0, lists: 0, records: 0 });
  });

  test('accepts the longest name the form allows', async () => {
    const { owner } = await team();
    await create(await signIn(owner), { name: 'a'.repeat(80), template: 'blank' }).expect(201);
  });
});

describe('POST /api/boards: repeats', () => {
  test('a repeat of the same request answers 200 with the same board, and creates nothing more', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    const first = await create(token, SPRINT).expect(201);
    const again = await create(token, { name: ' First  board ', template: 'sprint' });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ success: true, message: 'OK', data: first.body.data });
    expect(await Board.countDocuments()).toBe(1);
    expect(await List.countDocuments()).toBe(5);
  });

  test('a rapid double submit, and five at once, make one board with one set of lists', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    const responses = await Promise.all(Array.from({ length: 5 }, () => create(token, SPRINT)));
    expect(responses.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(new Set(responses.map((r) => r.body.data.id)).size).toBe(1);
    expect(await Board.countDocuments()).toBe(1);
    expect(await List.countDocuments()).toBe(5);
  });

  test('a different name or template, another person, or a later request makes a new board', async () => {
    const { owner, member } = await team();
    const token = await signIn(owner);
    const first = await create(token, SPRINT).expect(201);
    await create(token, { name: 'Second board', template: 'sprint' }).expect(201);
    await create(token, { name: 'First board', template: 'bugs' }).expect(201);
    await create(await signIn(member), SPRINT).expect(201);
    // Once the repeat window has passed (MongoDB may not have removed the record yet).
    await MutationRecord.updateMany({}, { expiresAt: new Date(Date.now() - 1000) });
    const later = await create(token, SPRINT).expect(201);
    expect(later.body.data.id).not.toBe(first.body.data.id);
    expect(await Board.countDocuments()).toBe(5);
    expect(REPEAT_WINDOW_MS).toBe(10_000);
  });

  test('a repeat made while the first is still running waits for it, and gets its board', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    const original = List.insertMany.bind(List);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    jest.spyOn(List, 'insertMany').mockImplementationOnce(async (...args) => { await gate; return original(...args); });
    const first = create(token, SPRINT).then((r) => r);
    while (!(await MutationRecord.exists({}))) await new Promise((r) => { setTimeout(r, 20); });
    const second = create(token, SPRINT).then((r) => r);
    await new Promise((r) => { setTimeout(r, 300); });
    release();
    const [a, b] = await Promise.all([first, second]);
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.body.data.id).toBe(a.body.data.id);
    expect(await Board.countDocuments()).toBe(1);
  });

  test('a repeat whose first request failed makes the board itself', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    jest.spyOn(List, 'insertMany').mockImplementationOnce(async () => { await gate; throw new Error('disk full'); });
    const first = create(token, SPRINT).then((r) => r);
    while (!(await MutationRecord.exists({}))) await new Promise((r) => { setTimeout(r, 20); });
    const second = create(token, SPRINT).then((r) => r);
    await new Promise((r) => { setTimeout(r, 200); });
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.body).toEqual(HIDDEN);
    expect(b.status).toBe(201);
    expect(await Board.countDocuments()).toBe(1);
    expect(await listsOf(b.body.data.id)).toHaveLength(5);
  });

  test('a repeat gives up with 409 when the first request never finishes', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    // A first request that started but never finished (for example, its server stopped).
    await create(token, SPRINT).expect(201);
    await MutationRecord.updateMany({}, { body: null });
    const started = Date.now();
    const response = await create(token, SPRINT);
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ success: false, message: 'This board is still being created. Try again in a moment.' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(REPEAT_WAIT_MS - 200);
    expect(await Board.countDocuments()).toBe(1);
  }, 15_000);

  test('a repeat of a board that was since removed makes a new one', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    const first = await create(token, SPRINT).expect(201);
    await Board.deleteOne({ _id: first.body.data.id });
    const again = await create(token, SPRINT).expect(201);
    expect(again.body.data.id).not.toBe(first.body.data.id);
  });

  test('gives up with 409 when the repeat record keeps reappearing', async () => {
    const { owner } = await team();
    jest.spyOn(MutationRecord, 'create').mockRejectedValue(Object.assign(new Error('E11000'), { code: 11000 }));
    jest.spyOn(MutationRecord, 'findOne').mockResolvedValue(null);
    const response = await create(await signIn(owner), SPRINT);
    expect(response.status).toBe(409);
    expect(await Board.countDocuments()).toBe(0);
  });
});

describe('POST /api/boards: failures leave nothing behind (no transactions)', () => {
  test('a failed list write removes the board and its repeat record, and hides the details', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    jest.spyOn(List, 'insertMany').mockRejectedValueOnce(new Error('disk full at 10.0.0.5'));
    const response = await create(token, SPRINT);
    expect(response.status).toBe(500);
    expect(response.body).toEqual(HIDDEN);
    expect(await counts()).toEqual({ boards: 0, lists: 0, records: 0 });
    await create(token, SPRINT).expect(201); // trying again works at once
  });

  test('a list write that fails half way removes the lists already written', async () => {
    const { owner } = await team();
    const original = List.insertMany.bind(List);
    jest.spyOn(List, 'insertMany').mockImplementationOnce(async (docs, options) => {
      await original(docs.slice(0, 2), options);
      throw new Error('connection reset');
    });
    expect((await create(await signIn(owner), SPRINT)).body).toEqual(HIDDEN);
    expect(await counts()).toEqual({ boards: 0, lists: 0, records: 0 });
  });

  test('losing the repeat record before finishing undoes the board', async () => {
    const { owner } = await team();
    jest.spyOn(MutationRecord, 'updateOne').mockResolvedValueOnce({ modifiedCount: 0 });
    expect((await create(await signIn(owner), SPRINT)).body).toEqual(HIDDEN);
    expect(await counts()).toEqual({ boards: 0, lists: 0, records: 0 });
  });

  test('if the undo itself fails, the original error is still hidden and the leftover is logged', async () => {
    const { owner } = await team();
    jest.spyOn(List, 'insertMany').mockRejectedValueOnce(new Error('first failure'));
    jest.spyOn(Board, 'deleteOne').mockRejectedValueOnce(new Error('second failure'));
    expect((await create(await signIn(owner), SPRINT)).body).toEqual(HIDDEN);
    const logged = errors.mock.calls.map((args) => String(args[0]?.message ?? args[0]));
    expect(logged).toEqual(expect.arrayContaining([expect.stringMatching(/^Could not undo a failed board creation \(board [a-f0-9]{24}\): second failure$/)]));
  });

  test('an unexpected error while claiming the request is a 500, and creates nothing', async () => {
    const { owner } = await team();
    jest.spyOn(MutationRecord, 'create').mockRejectedValueOnce(new Error('connection reset'));
    expect((await create(await signIn(owner), SPRINT)).body).toEqual(HIDDEN);
    expect(await Board.countDocuments()).toBe(0);
  });
});

// Two boards with cards and comments, written directly: only POST /api/boards exists so far.
async function boardWithCards(workspace, author, extra = {}) {
  const board = await Board.create({ workspace: workspace._id, name: 'Sprint 4 · Core', ...extra });
  const lists = await List.insertMany(starterLists('sprint').map((l) => ({ ...l, board: board._id })));
  const [todo, review, done] = [lists[1], lists[3], lists[4]];
  const a = await Card.create({ board: board._id, list: todo._id, position: 2, title: 'Second', assignees: [author._id], labels: ['frontend'], checklist: [{ id: 'k1', text: 'Step', done: true }] });
  const b = await Card.create({ board: board._id, list: todo._id, position: 1, title: 'First', dependencies: [a._id] });
  await Card.create({ board: board._id, list: review._id, position: 1, title: 'In review' });
  await Card.create({ board: board._id, list: done._id, position: 1, title: 'Shipped' });
  await Comment.create({ clientId: 'c_1', card: a._id, author: author._id, text: 'One' });
  await Comment.create({ clientId: 'c_2', card: a._id, author: author._id, text: 'Two' });
  return { board, lists, a, b };
}

describe('GET /api/boards/:id', () => {
  test('a newly created board opens with its starter lists, in order', async () => {
    const { member } = await team();
    const token = await signIn(member);
    const { body } = await create(token, { name: 'Bugs', template: 'bugs' }).expect(201);
    const response = await open(token, body.data.id).expect(200);
    expect(response.body.data.board).toEqual(body.data);
    expect(response.body.data.cards).toEqual([]);
    expect(response.body.data.lists.map(({ name, position, stage, archived, collapsed, boardId }) => [name, position, stage, archived, collapsed, boardId]))
      .toEqual(EXPECTED.bugs.map(([name, stage], i) => [name, i + 1, stage, false, false, body.data.id]));
    for (const l of response.body.data.lists) expect(Object.keys(l).sort()).toEqual(['archived', 'boardId', 'collapsed', 'id', 'name', 'position', 'stage']);
  });

  test('returns cards in the shape the board screen reads, without internal fields', async () => {
    const { owner, member, workspace } = await team();
    const { board, lists, a, b } = await boardWithCards(workspace, owner);
    const response = await open(await signIn(member), board._id).expect(200);
    const cards = response.body.data.cards;
    expect(cards.map((c) => c.title)).toEqual(['First', 'In review', 'Shipped', 'Second']);
    expect(cards.find((c) => c.title === 'Second')).toEqual({
      id: a.displayId, boardId: String(board._id), listId: String(lists[1]._id), position: 2, title: 'Second', description: '', priority: 'medium',
      labels: ['frontend'], assigneeIds: [String(owner._id)], startDate: null, dueDate: null, dependencyIds: [], checklist: [{ id: 'k1', text: 'Step', done: true }],
      version: 1, createdAt: a.createdAt.toISOString(), updatedAt: a.updatedAt.toISOString(), done: false, completedAt: null, commentCount: 2,
    });
    expect(cards.find((c) => c.title === 'First').dependencyIds).toEqual([a.displayId]);
    expect(cards.find((c) => c.id === b.displayId).commentCount).toBe(0);
    expect(cards.find((c) => c.title === 'Shipped').done).toBe(true);
    expect(JSON.stringify(response.body)).not.toMatch(/_id|__v|viewers|passwordHash/);
  });

  test('uses the client id of a list added in the app, and leaves out a card whose list is elsewhere', async () => {
    const { owner, workspace } = await team();
    const { board } = await boardWithCards(workspace, owner);
    const added = await List.create({ board: board._id, clientId: 'l_client', name: 'Added', position: 6 });
    await Card.create({ board: board._id, list: added._id, position: 1, title: 'On added' });
    await Card.create({ board: board._id, list: new mongoose.Types.ObjectId(), position: 1, title: 'Orphan' });
    const { body } = await open(await signIn(owner), board._id).expect(200);
    expect(body.data.lists.at(-1).id).toBe('l_client');
    expect(body.data.cards.find((c) => c.title === 'On added').listId).toBe('l_client');
    expect(body.data.cards.some((c) => c.title === 'Orphan')).toBe(false);
  });

  test('a viewer opens only boards shared with them', async () => {
    const { owner, viewer, workspace } = await team();
    const hidden = await Board.create({ workspace: workspace._id, name: 'Hidden' });
    const shared = await Board.create({ workspace: workspace._id, name: 'Shared', viewers: [viewer._id] });
    const token = await signIn(viewer);
    expect((await open(token, hidden._id)).body).toEqual(NO_PERMISSION);
    const { body } = await open(token, shared._id).expect(200);
    expect(body.data.board.sharedWithGuests).toBe(true);
    expect((await open(await signIn(owner), hidden._id)).body.data.board.sharedWithGuests).toBe(false);
  });

  test("never opens another workspace's board, an unknown id or a malformed one", async () => {
    const { owner } = await team();
    const stranger = await person('Stranger', 6);
    const other = await workspaceOf(stranger, 'other');
    const foreign = await Board.create({ workspace: other._id, name: 'Theirs' });
    const token = await signIn(owner);
    for (const id of [foreign._id, new mongoose.Types.ObjectId(), 'not-an-id', 'AAAAAAAAAAAAAAAAAAAAAAAA']) {
      const response = await open(token, id);
      expect(response.status).toBe(404);
      expect(response.body).toEqual(NOT_FOUND);
    }
  });

  test('refuses a request without a session or a workspace', async () => {
    const { workspace } = await team();
    const board = await Board.create({ workspace: workspace._id, name: 'B' });
    expect((await open(null, board._id)).status).toBe(401);
    expect((await open(await signIn(await person('Lone', 5)), board._id)).body).toEqual(NO_WORKSPACE);
  });
});

describe('GET /api/boards', () => {
  test("lists the workspace's boards in creation order, with stage counts", async () => {
    const { owner, member, workspace } = await team();
    const { board } = await boardWithCards(workspace, owner);
    const token = await signIn(member);
    const created = await create(token, { name: 'Empty', template: 'blank' }).expect(201);
    const response = await list(token).expect(200);
    expect(response.body.data).toEqual([
      { id: String(board._id), workspaceId: String(workspace._id), name: 'Sprint 4 · Core', startDate: null, endDate: null, version: 1, sharedWithGuests: false, counts: { total: 4, done: 1, review: 1, progress: 0, overdue: 0 } },
      { ...created.body.data, counts: { total: 0, done: 0, review: 0, progress: 0, overdue: 0 } },
    ]);
  });

  test("counts overdue cards: not done and due before the person's today", async () => {
    const { owner, workspace } = await team();
    const { board, lists } = await boardWithCards(workspace, owner);
    const [todo, done] = [lists[1], lists[4]];
    const today = new Date().toISOString().slice(0, 10);
    const day = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
    await Card.create([
      { board: board._id, list: todo._id, position: 5, title: 'Late', dueDate: day(-3) },
      { board: board._id, list: todo._id, position: 6, title: 'Due yesterday', dueDate: day(-1) },
      { board: board._id, list: todo._id, position: 7, title: 'Due today', dueDate: today },
      { board: board._id, list: done._id, position: 5, title: 'Late but done', dueDate: day(-3) },
    ]);
    const token = await signIn(owner);
    const overdue = async (query = '') => (await auth(request(app).get(`/api/boards${query}`), token).expect(200)).body.data[0].counts.overdue;
    expect(await overdue()).toBe(2);
    // The person's date, a day either side of the server's: "Due today" counts once their day has moved on.
    expect(await overdue(`?today=${day(1)}`)).toBe(3);
    expect(await overdue(`?today=${day(-1)}`)).toBe(1);
    // Too far off, or not a date: the server's own date.
    expect(await overdue(`?today=${day(30)}`)).toBe(2);
    expect(await overdue('?today=yesterday')).toBe(2);
  });

  test('readToday: a real date within a day of the UTC date, otherwise the UTC date', () => {
    const now = new Date('2026-12-11T23:30:00Z');
    expect(readToday('2026-12-12', now)).toBe('2026-12-12');
    expect(readToday('2026-12-10', now)).toBe('2026-12-10');
    expect(readToday('2026-12-13', now)).toBe('2026-12-11');
    expect(readToday('2026-02-30', now)).toBe('2026-12-11');
    expect(readToday(['2026-12-12'], now)).toBe('2026-12-11');
    expect(readToday(undefined, now)).toBe('2026-12-11');
  });

  test("a viewer sees only boards shared with them; nobody sees another workspace's boards", async () => {
    const { owner, viewer, workspace } = await team();
    await Board.create({ workspace: workspace._id, name: 'Hidden' });
    await Board.create({ workspace: workspace._id, name: 'Shared', viewers: [viewer._id] });
    const stranger = await person('Stranger', 6);
    const other = await workspaceOf(stranger, 'other');
    await Board.create({ workspace: other._id, name: 'Theirs' });
    expect((await list(await signIn(viewer))).body.data.map((b) => [b.name, b.sharedWithGuests])).toEqual([['Shared', true]]);
    expect((await list(await signIn(owner))).body.data.map((b) => [b.name, b.sharedWithGuests])).toEqual([['Hidden', false], ['Shared', true]]);
  });

  test('refuses a request without a session or a workspace', async () => {
    expect((await list(null)).status).toBe(401);
    expect((await list(await signIn(await person('Lone', 5)))).body).toEqual(NO_WORKSPACE);
  });
});
