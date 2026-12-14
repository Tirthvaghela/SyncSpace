import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Counter, List, Membership, MutationRecord, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { supportsTransactions } from '../../src/services/workspaceService.js';
import { useTestDatabase } from '../setup/database.js';

// POST /api/boards/:id/lists, as the mock (client/src/mocks/handlers/boards.js) and the
// frontend's addList (client/src/stores/boardStore.js). The in-memory server is standalone, so
// a failed step is undone by hand here; listTransactions.test.js covers transactions.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(20_000);

const NO_PERMISSION = { success: false, message: "You don't have permission to do that." };
const BOARD_GONE = { success: false, message: 'This board does not exist or was removed.' };
const BAD_NAME = { success: false, message: 'Give the list a name of up to 60 characters.' };
const BAD_ID = { success: false, message: 'That list id is not valid.' };
const TAKEN = { success: false, message: 'A list with this id already exists.' };
const REUSED = { success: false, message: 'This clientMutationId was already used for a different request.' };
const HIDDEN = { success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) };
const LIST_KEYS = ['archived', 'boardId', 'collapsed', 'id', 'name', 'position', 'stage'];

let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_${seq}`; };
let lid = 0;
const newListId = () => { lid += 1; return `list_${String(lid).padStart(8, '0')}-test`; };
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

const person = (first, n, extra = {}) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
  passwordHash, color: `var(--user-${n})`, verified: true, ...extra,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
async function workspaceOf(owner, slug, others = []) {
  const workspace = await Workspace.create({ name: `Space ${slug}`, slug, badge: 'SP', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], ...others]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  return workspace;
}
const auth = (call, token) => (token ? call.set('Authorization', `Bearer ${token}`) : call);
const addList = (token, boardId, body) => auth(request(app).post(`/api/boards/${boardId}/lists`), token).send(body);
const openBoard = (token, id) => auth(request(app).get(`/api/boards/${id}`), token);
const boardVersion = async (id) => (await Board.findById(id)).version;

// A Sprint board (5 template lists, positions 1-5) made through the API.
async function team() {
  const [owner, admin, member, viewer] = await Promise.all([person('Tirth', 1), person('Aadarsh', 2), person('Mimansa', 3), person('Priyanka', 4)]);
  const workspace = await workspaceOf(owner, 'team-3', [[admin, 'admin'], [member, 'member'], [viewer, 'viewer']]);
  const tokens = Object.fromEntries(await Promise.all(Object.entries({ owner, admin, member, viewer }).map(async ([k, u]) => [k, await signIn(u)])));
  const board = (await request(app).post('/api/boards').set('Authorization', `Bearer ${tokens.owner}`).send({ name: 'Sprint', template: 'sprint' }).expect(201)).body.data;
  return { owner, admin, member, viewer, workspace, tokens, board };
}
const body = (overrides = {}) => ({ id: newListId(), name: 'QA', clientMutationId: mid(), ...overrides });
const userLists = (board) => List.find({ board: board.id, clientId: { $exists: true } });

test('this file runs without transactions (the undo path)', async () => {
  expect(await supportsTransactions()).toBe(false);
});

describe('POST /api/boards/:id/lists: creating', () => {
  test('200 with { list, version }: the list in exactly the board\'s shape, at the end, not archived, no stage', async () => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    const sent = body({ name: 'QA' });
    const response = await addList(t.tokens.member, t.board.id, sent).expect(200);
    expect(response.body).toEqual({
      success: true,
      message: 'OK',
      data: { list: { id: sent.id, boardId: t.board.id, name: 'QA', position: 6, archived: false, stage: null, collapsed: false }, version: before + 1 },
    });
    expect(Object.keys(response.body.data.list).sort()).toEqual(LIST_KEYS);
    expect(await boardVersion(t.board.id)).toBe(before + 1);
  });

  test('GET /api/boards/:id then lists it, in the same shape, after the template lists', async () => {
    const t = await team();
    const created = (await addList(t.tokens.owner, t.board.id, body({ name: 'Blocked' })).expect(200)).body.data.list;
    const { lists } = (await openBoard(t.tokens.owner, t.board.id).expect(200)).body.data;
    expect(lists.map((l) => l.name)).toEqual(['Backlog', 'To do', 'In progress', 'Review', 'Done', 'Blocked']);
    expect(lists.at(-1)).toEqual(created);
  });

  test('owners, admins and members may add lists', async () => {
    const t = await team();
    for (const who of ['owner', 'admin', 'member']) await addList(t.tokens[who], t.board.id, body()).expect(200);
    expect(await userLists(t.board)).toHaveLength(3);
  });

  test('a list named "Done" still has no stage, so it never counts cards as done', async () => {
    const t = await team();
    const { list } = (await addList(t.tokens.owner, t.board.id, body({ name: 'Done' })).expect(200)).body.data;
    expect(list.stage).toBeNull();
    expect((await List.findOne({ clientId: list.id })).stage).toBeNull();
  });

  test('without an id, one is made like the frontend\'s ("list_<uuid>"), and a repeat gets the same list', async () => {
    const t = await team();
    const sent = { name: 'No id', clientMutationId: mid() };
    const first = (await addList(t.tokens.owner, t.board.id, sent).expect(200)).body.data;
    expect(first.list.id).toMatch(/^list_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const again = (await addList(t.tokens.owner, t.board.id, sent).expect(200)).body.data;
    expect(again).toEqual(first);
    expect(await userLists(t.board)).toHaveLength(1);
    // A null id is treated like a missing one, as in the mock.
    const nulled = (await addList(t.tokens.owner, t.board.id, { id: null, name: 'Null id', clientMutationId: mid() }).expect(200)).body.data;
    expect(nulled.list.id).toMatch(/^list_/);
  });

  test('names are trimmed; spaces inside are kept as sent', async () => {
    const t = await team();
    const { list } = (await addList(t.tokens.owner, t.board.id, body({ name: '  Ready   for  QA \t' })).expect(200)).body.data;
    expect(list.name).toBe('Ready   for  QA');
  });

  test('1 and 60 characters are allowed', async () => {
    const t = await team();
    await addList(t.tokens.owner, t.board.id, body({ name: 'A' })).expect(200);
    const long = 'x'.repeat(60);
    expect((await addList(t.tokens.owner, t.board.id, body({ name: ` ${long} ` })).expect(200)).body.data.list.name).toBe(long);
  });

  test('positions: after the highest list, archived ones included', async () => {
    const t = await team();
    await List.updateOne({ board: t.board.id, name: 'Done' }, { archived: true, position: 40 });
    const { list } = (await addList(t.tokens.owner, t.board.id, body()).expect(200)).body.data;
    expect(list.position).toBe(41);
  });

  test('positions keep growing after a template is applied to a now-empty board', async () => {
    const t = await team();
    await addList(t.tokens.owner, t.board.id, body()).expect(200); // 6
    await request(app).post(`/api/boards/${t.board.id}/template`).set('Authorization', `Bearer ${t.tokens.owner}`).send({ template: 'blank' }).expect(200);
    const { list } = (await addList(t.tokens.owner, t.board.id, body()).expect(200)).body.data;
    expect(list.position).toBe(7); // never reuses a position handed out before
    const { lists } = (await openBoard(t.tokens.owner, t.board.id).expect(200)).body.data;
    expect(lists.map((l) => l.name).at(-1)).toBe('QA');
  });

  test('ten lists added at once get ten different positions after the template\'s', async () => {
    const t = await team();
    const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => addList(t.tokens.owner, t.board.id, body({ name: `L${i}` }))));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    const positions = responses.map((r) => r.body.data.list.position).sort((a, b) => a - b);
    expect(positions).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    const versions = responses.map((r) => r.body.data.version).sort((a, b) => a - b);
    expect(new Set(versions).size).toBe(10);
    expect(await boardVersion(t.board.id)).toBe(Math.max(...versions));
  });
});

describe('POST /api/boards/:id/lists: refused', () => {
  test.each([
    ['missing', undefined],
    ['empty', ''],
    ['only spaces', '   '],
    ['61 characters', 'x'.repeat(61)],
    ['a newline', 'To\ndo'],
    ['a tab inside', 'To\tdo'],
    ['a NUL', 'To\u0000do'],
    ['DEL', 'To\u007fdo'],
    ['not a string', 42],
    ['null', null],
  ])('a name that is %s: 400 with the mock\'s message, nothing written', async (_, name) => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    expect((await addList(t.tokens.owner, t.board.id, body({ name })).expect(400)).body).toEqual(BAD_NAME);
    expect(await userLists(t.board)).toHaveLength(0);
    expect(await boardVersion(t.board.id)).toBe(before);
  });

  test.each([
    ['24 hex characters (a database id)', '0123456789abcdef01234567'],
    ['24 hex characters in capitals', '0123456789ABCDEF01234567'],
    ['too long', `list_${'x'.repeat(60)}`],
    ['other characters', 'list one'],
    ['empty', ''],
    ['not a string', 12],
  ])('an id that is %s: 400', async (_, id) => {
    const t = await team();
    expect((await addList(t.tokens.owner, t.board.id, body({ id })).expect(400)).body).toEqual(BAD_ID);
    expect(await userLists(t.board)).toHaveLength(0);
  });

  test('another list\'s database id cannot be taken over: one of the template lists\' ids is refused', async () => {
    const t = await team();
    const template = await List.findOne({ board: t.board.id, name: 'To do' });
    expect((await addList(t.tokens.owner, t.board.id, body({ id: String(template._id) })).expect(400)).body).toEqual(BAD_ID);
  });

  test.each([
    ['an unknown field', { stage: 'done' }, 'Unsupported field: stage.'],
    ['a position', { position: 1 }, 'Unsupported field: position.'],
    ['archived', { archived: true }, 'Unsupported field: archived.'],
    ['a board id', { boardId: 'x' }, 'Unsupported field: boardId.'],
  ])('%s: 400, nothing written', async (_, extra, message) => {
    const t = await team();
    expect((await addList(t.tokens.owner, t.board.id, body(extra)).expect(400)).body).toEqual({ success: false, message });
    expect(await userLists(t.board)).toHaveLength(0);
  });

  test.each([['missing', undefined], ['malformed', 'has spaces'], ['too long', 'm'.repeat(65)]])('a clientMutationId that is %s: 400', async (_, clientMutationId) => {
    const t = await team();
    expect((await addList(t.tokens.owner, t.board.id, body({ clientMutationId })).expect(400)).body).toEqual({ success: false, message: 'Every change needs a valid clientMutationId.' });
  });

  test('a body that is not an object: 400', async () => {
    const t = await team();
    await auth(request(app).post(`/api/boards/${t.board.id}/lists`), t.tokens.owner).set('Content-Type', 'application/json').send('[1]').expect(400);
  });

  test('signed out: 401', async () => {
    const t = await team();
    expect((await addList(null, t.board.id, body()).expect(401)).body).toEqual({ success: false, message: 'Your session has ended. Log in again.' });
  });

  test('an account no longer verified: 403, as on every other write', async () => {
    const t = await team();
    await User.updateOne({ _id: t.member._id }, { verified: false });
    expect((await addList(t.tokens.member, t.board.id, body()).expect(403)).body).toEqual({ success: false, message: 'Verify your email before continuing.', data: { unverified: true } });
    expect(await userLists(t.board)).toHaveLength(0);
  });

  test('a Viewer: 403 on a board not shared with them, and on one that is', async () => {
    const t = await team();
    expect((await addList(t.tokens.viewer, t.board.id, body()).expect(403)).body).toEqual(NO_PERMISSION);
    await Board.updateOne({ _id: t.board.id }, { $addToSet: { viewers: t.viewer._id } });
    expect((await addList(t.tokens.viewer, t.board.id, body()).expect(403)).body).toEqual(NO_PERMISSION);
    expect(await userLists(t.board)).toHaveLength(0);
  });

  test('a board in another workspace, an unknown board, a malformed id: the same 404', async () => {
    const t = await team();
    const manish = await person('Manish', 5);
    await workspaceOf(manish, 'elsewhere');
    const theirs = (await request(app).post('/api/boards').set('Authorization', `Bearer ${await signIn(manish)}`).send({ name: 'Theirs', template: 'blank' }).expect(201)).body.data;
    for (const id of [theirs.id, '0123456789abcdef01234567', 'not-an-id']) {
      expect((await addList(t.tokens.owner, id, body()).expect(404)).body).toEqual(BOARD_GONE);
    }
    expect(await List.countDocuments({ clientId: { $exists: true } })).toBe(0);
  });

  test('a member who has left the workspace: refused, nothing written', async () => {
    const t = await team();
    await Membership.deleteOne({ user: t.member._id });
    await addList(t.tokens.member, t.board.id, body()).expect(403);
    expect(await userLists(t.board)).toHaveLength(0);
  });
});

describe('POST /api/boards/:id/lists: repeats and duplicates', () => {
  test('the same clientMutationId and body: the original answer, no second list, no new version', async () => {
    const t = await team();
    const sent = body();
    const first = (await addList(t.tokens.owner, t.board.id, sent).expect(200)).body;
    const version = await boardVersion(t.board.id);
    const again = (await addList(t.tokens.owner, t.board.id, sent).expect(200)).body;
    expect(again).toEqual(first);
    expect(await userLists(t.board)).toHaveLength(1);
    expect(await boardVersion(t.board.id)).toBe(version);
  });

  test('the same request five times at once: one list', async () => {
    const t = await team();
    const sent = body();
    const responses = await Promise.all(Array.from({ length: 5 }, () => addList(t.tokens.owner, t.board.id, sent)));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(new Set(responses.map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect(await userLists(t.board)).toHaveLength(1);
  });

  test('a repeat checks access again: a member who left gets no answer from the earlier request', async () => {
    const t = await team();
    const sent = body();
    await addList(t.tokens.member, t.board.id, sent).expect(200);
    await Membership.deleteOne({ user: t.member._id });
    await addList(t.tokens.member, t.board.id, sent).expect(403);
  });

  test('the same clientMutationId with a different body: 409', async () => {
    const t = await team();
    const sent = body();
    await addList(t.tokens.owner, t.board.id, sent).expect(200);
    expect((await addList(t.tokens.owner, t.board.id, { ...sent, name: 'Other' }).expect(409)).body).toEqual(REUSED);
    expect(await userLists(t.board)).toHaveLength(1);
  });

  test('a list id already used, under another clientMutationId: 409; the refusal is not remembered', async () => {
    const t = await team();
    const id = newListId();
    await addList(t.tokens.owner, t.board.id, body({ id })).expect(200);
    const version = await boardVersion(t.board.id);
    const retry = body({ id });
    expect((await addList(t.tokens.owner, t.board.id, retry).expect(409)).body).toEqual(TAKEN);
    expect(await MutationRecord.exists({ clientMutationId: retry.clientMutationId })).toBeNull();
    expect(await boardVersion(t.board.id)).toBe(version);
  });

  test('a list id used on another board, even in another workspace: 409 (ids are unique everywhere)', async () => {
    const t = await team();
    const manish = await person('Manish', 5);
    await workspaceOf(manish, 'elsewhere');
    const theirToken = await signIn(manish);
    const theirs = (await request(app).post('/api/boards').set('Authorization', `Bearer ${theirToken}`).send({ name: 'Theirs', template: 'blank' }).expect(201)).body.data;
    const id = newListId();
    await addList(theirToken, theirs.id, body({ id })).expect(200);
    expect((await addList(t.tokens.owner, t.board.id, body({ id })).expect(409)).body).toEqual(TAKEN);
  });

  test('the same list id from two requests at once: one 200, one 409', async () => {
    const t = await team();
    for (let round = 0; round < 5; round += 1) {
      const id = newListId();
      const responses = await Promise.all([addList(t.tokens.owner, t.board.id, body({ id })), addList(t.tokens.admin, t.board.id, body({ id }))]);
      expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(responses.find((r) => r.status === 409).body).toEqual(TAKEN);
      expect(await List.countDocuments({ clientId: id })).toBe(1);
    }
  });

  test('a duplicate-key race at the insert itself (after the check passed): 409, the claim released', async () => {
    const t = await team();
    const sent = body();
    jest.spyOn(List, 'create').mockRejectedValueOnce(Object.assign(new Error('E11000 duplicate key'), { code: 11000, keyPattern: { clientId: 1 } }));
    expect((await addList(t.tokens.owner, t.board.id, sent).expect(409)).body).toEqual(TAKEN);
    expect(await MutationRecord.exists({ clientMutationId: sent.clientMutationId })).toBeNull();
    expect(await userLists(t.board)).toHaveLength(0);
  });
});

describe('POST /api/boards/:id/lists: a failed step is undone (no transactions)', () => {
  test.each([
    ['the position counter', () => jest.spyOn(Counter.collection, 'findOneAndUpdate').mockRejectedValueOnce(new Error('disk full'))],
    ['the list insert', () => jest.spyOn(List, 'create').mockRejectedValueOnce(new Error('disk full'))],
    ['the board version', () => jest.spyOn(Board, 'findOneAndUpdate').mockRejectedValueOnce(new Error('disk full'))],
    ['the repeat record', () => jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'))],
  ])('%s fails: 500, no list and no remembered answer; the version never goes down; a retry works', async (_, fail) => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    const sent = body();
    fail();
    expect((await addList(t.tokens.owner, t.board.id, sent).expect(500)).body).toEqual(HIDDEN);
    expect(await userLists(t.board)).toHaveLength(0);
    expect(await MutationRecord.exists({ clientMutationId: sent.clientMutationId })).toBeNull();
    expect(await boardVersion(t.board.id)).toBeGreaterThanOrEqual(before);
    jest.restoreAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const retried = (await addList(t.tokens.owner, t.board.id, sent).expect(200)).body.data;
    expect(retried.version).toBe(await boardVersion(t.board.id));
    expect(retried.version).toBeGreaterThan(before);
    expect(await userLists(t.board)).toHaveLength(1);
  });

  test('the undo removes only this request\'s list', async () => {
    const t = await team();
    await addList(t.tokens.owner, t.board.id, body({ name: 'Kept' })).expect(200);
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
    await addList(t.tokens.owner, t.board.id, body({ name: 'Undone' })).expect(500);
    expect((await userLists(t.board)).map((l) => l.name)).toEqual(['Kept']);
    expect(await List.countDocuments({ board: t.board.id })).toBe(6);
  });
});
