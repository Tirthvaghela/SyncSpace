import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, List, Membership, MutationRecord, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { supportsTransactions } from '../../src/services/workspaceService.js';
import { useTestDatabase } from '../setup/database.js';

// PATCH /api/lists/:id, as the mock (client/src/mocks/handlers/boards.js) and the frontend's
// updateList and archiveList (client/src/stores/boardStore.js). Standalone database, so a failed
// step is undone by hand here; listTransactions.test.js covers transactions.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(20_000);

const NO_PERMISSION = { success: false, message: "You don't have permission to do that." };
const BOARD_GONE = { success: false, message: 'This board does not exist or was removed.' };
const LIST_GONE = { success: false, message: 'This list does not exist or was removed.' };
const BAD_NAME = { success: false, message: 'Give the list a name of up to 60 characters.' };
const BAD_ARCHIVED = { success: false, message: 'The archived value is not valid.' };
const REUSED = { success: false, message: 'This clientMutationId was already used for a different request.' };
const HIDDEN = { success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) };

let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

const person = (first, n) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
  passwordHash, color: `var(--user-${n})`, verified: true,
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
const patchList = (token, id, body) => auth(request(app).patch(`/api/lists/${encodeURIComponent(id)}`), token).send(body);
const boardVersion = async (id) => (await Board.findById(id)).version;
const stored = async (t, id = t.qa) => List.findOne({ $or: [{ clientId: id }, ...(/^[a-f0-9]{24}$/.test(id) ? [{ _id: id }] : [])] });

// A Sprint board, plus "QA" added in the app (client id), and the template's "To do" (database id).
async function team() {
  const [owner, admin, member, viewer] = await Promise.all([person('Tirth', 1), person('Aadarsh', 2), person('Mimansa', 3), person('Priyanka', 4)]);
  const workspace = await workspaceOf(owner, 'team-3', [[admin, 'admin'], [member, 'member'], [viewer, 'viewer']]);
  const tokens = Object.fromEntries(await Promise.all(Object.entries({ owner, admin, member, viewer }).map(async ([k, u]) => [k, await signIn(u)])));
  const board = (await request(app).post('/api/boards').set('Authorization', `Bearer ${tokens.owner}`).send({ name: 'Sprint', template: 'sprint' }).expect(201)).body.data;
  const qa = (await request(app).post(`/api/boards/${board.id}/lists`).set('Authorization', `Bearer ${tokens.owner}`)
    .send({ id: 'list_qa', name: 'QA', clientMutationId: mid() }).expect(200)).body.data.list.id;
  const lists = (await request(app).get(`/api/boards/${board.id}`).set('Authorization', `Bearer ${tokens.owner}`).expect(200)).body.data.lists;
  const todo = lists.find((l) => l.name === 'To do').id;
  return { owner, admin, member, viewer, workspace, tokens, board, qa, todo };
}

test('this file runs without transactions (the undo path)', async () => {
  expect(await supportsTransactions()).toBe(false);
});

describe('PATCH /api/lists/:id: changes', () => {
  test('rename: 200 with { list, version }, the list in the board\'s shape, trimmed, spaces inside kept', async () => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    const response = await patchList(t.tokens.member, t.qa, { name: '  Ready   for QA ', clientMutationId: mid() }).expect(200);
    expect(response.body).toEqual({
      success: true,
      message: 'OK',
      data: { list: { id: 'list_qa', boardId: t.board.id, name: 'Ready   for QA', position: 6, archived: false, stage: null, collapsed: false }, version: before + 1 },
    });
    expect(await boardVersion(t.board.id)).toBe(before + 1);
    const { lists } = (await request(app).get(`/api/boards/${t.board.id}`).set('Authorization', `Bearer ${t.tokens.owner}`)).body.data;
    expect(lists.find((l) => l.id === 'list_qa')).toEqual(response.body.data.list);
  });

  test('a template list, addressed by its database id, keeps its stage when renamed', async () => {
    const t = await team();
    const done = await List.findOne({ board: t.board.id, name: 'Done' });
    const { list } = (await patchList(t.tokens.owner, String(done._id), { name: 'Shipped', clientMutationId: mid() }).expect(200)).body.data;
    expect(list).toMatchObject({ id: String(done._id), name: 'Shipped', stage: 'done' });
  });

  test('archive, then unarchive: the cards in it are untouched throughout', async () => {
    const t = await team();
    const card = (await request(app).post(`/api/boards/${t.board.id}/cards`).set('Authorization', `Bearer ${t.tokens.owner}`)
      .send({ listId: t.todo, title: 'Stays', position: 1, clientMutationId: mid() }).expect(201)).body.data.card;
    const cardBefore = await Card.findOne({ displayId: card.id }).lean();
    const v0 = await boardVersion(t.board.id);
    expect((await patchList(t.tokens.owner, t.todo, { archived: true, clientMutationId: mid() }).expect(200)).body.data).toMatchObject({ list: { id: t.todo, archived: true }, version: v0 + 1 });
    expect((await patchList(t.tokens.owner, t.todo, { archived: false, clientMutationId: mid() }).expect(200)).body.data).toMatchObject({ list: { id: t.todo, archived: false }, version: v0 + 2 });
    expect(await Card.findOne({ displayId: card.id }).lean()).toEqual(cardBefore);
    const { cards } = (await request(app).get(`/api/boards/${t.board.id}`).set('Authorization', `Bearer ${t.tokens.owner}`)).body.data;
    expect(cards.map((c) => [c.id, c.listId])).toEqual([[card.id, t.todo]]);
  });

  test('name and archived together: both applied in one change, one version', async () => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    const { list, version } = (await patchList(t.tokens.owner, t.qa, { name: 'Old QA', archived: true, clientMutationId: mid() }).expect(200)).body.data;
    expect(list).toMatchObject({ name: 'Old QA', archived: true });
    expect(version).toBe(before + 1);
  });

  test('both together with an unusable name: 400, and archived is not applied either', async () => {
    const t = await team();
    expect((await patchList(t.tokens.owner, t.qa, { name: '', archived: true, clientMutationId: mid() }).expect(400)).body).toEqual(BAD_NAME);
    expect((await stored(t)).archived).toBe(false);
  });

  test('an empty change (only the clientMutationId): 200 with the list as it is, and the version still goes up, as in the mock', async () => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    const listBefore = await stored(t);
    const { list, version } = (await patchList(t.tokens.owner, t.qa, { clientMutationId: mid() }).expect(200)).body.data;
    expect(list).toMatchObject({ id: 'list_qa', name: 'QA', archived: false });
    expect(version).toBe(before + 1);
    expect((await stored(t)).updatedAt).toEqual(listBefore.updatedAt); // the list itself was not written
  });

  test('the same value again still counts as a change', async () => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    await patchList(t.tokens.owner, t.qa, { name: 'QA', clientMutationId: mid() }).expect(200);
    expect(await boardVersion(t.board.id)).toBe(before + 1);
  });

  test('owners, admins and members may change lists', async () => {
    const t = await team();
    for (const who of ['owner', 'admin', 'member']) await patchList(t.tokens[who], t.qa, { name: who, clientMutationId: mid() }).expect(200);
    expect((await stored(t)).name).toBe('member');
  });
});

describe('PATCH /api/lists/:id: refused', () => {
  test.each([
    ['empty', ''], ['only spaces', '   '], ['61 characters', 'x'.repeat(61)], ['a newline', 'A\nB'], ['a NUL', 'A\u0000B'],
    ['DEL', 'A\u007fB'], ['a number', 7], ['null', null],
  ])('a name that is %s: 400 with the mock\'s message, nothing changes', async (_, name) => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    expect((await patchList(t.tokens.owner, t.qa, { name, clientMutationId: mid() }).expect(400)).body).toEqual(BAD_NAME);
    expect((await stored(t)).name).toBe('QA');
    expect(await boardVersion(t.board.id)).toBe(before);
  });

  test.each([['"true"', 'true'], ['1', 1], ['0', 0], ['null', null], ['an object', {}]])('archived %s: 400, nothing changes', async (_, archived) => {
    const t = await team();
    expect((await patchList(t.tokens.owner, t.qa, { archived, clientMutationId: mid() }).expect(400)).body).toEqual(BAD_ARCHIVED);
    expect((await stored(t)).archived).toBe(false);
  });

  test.each([['stage', { stage: 'done' }], ['position', { position: 1 }], ['boardId', { boardId: 'x' }], ['id', { id: 'list_x' }], ['collapsed', { collapsed: true }]])(
    'an unknown field (%s): 400',
    async (field, extra) => {
      const t = await team();
      expect((await patchList(t.tokens.owner, t.qa, { ...extra, clientMutationId: mid() }).expect(400)).body).toEqual({ success: false, message: `Unsupported field: ${field}.` });
    },
  );

  test.each([['missing', undefined], ['malformed', 'has spaces']])('a clientMutationId that is %s: 400', async (_, clientMutationId) => {
    const t = await team();
    expect((await patchList(t.tokens.owner, t.qa, { name: 'X', clientMutationId }).expect(400)).body).toEqual({ success: false, message: 'Every change needs a valid clientMutationId.' });
  });

  test('signed out: 401; no longer verified: 403', async () => {
    const t = await team();
    await patchList(null, t.qa, { name: 'X', clientMutationId: mid() }).expect(401);
    await User.updateOne({ _id: t.member._id }, { verified: false });
    expect((await patchList(t.tokens.member, t.qa, { name: 'X', clientMutationId: mid() }).expect(403)).body.message).toBe('Verify your email before continuing.');
    expect((await stored(t)).name).toBe('QA');
  });

  test.each([
    ['unknown', 'list_nope'],
    ['an unused database id', '0123456789abcdef01234567'],
    ['malformed', 'not a list id!'],
    ['a database id in capitals (never a list\'s id)', null],
  ])('an %s list: 404 "This list does not exist or was removed."', async (_, id) => {
    const t = await team();
    const target = id ?? String((await List.findOne({ board: t.board.id, name: 'To do' }))._id).toUpperCase();
    expect((await patchList(t.tokens.owner, target, { name: 'X', clientMutationId: mid() }).expect(404)).body).toEqual(LIST_GONE);
  });

  test('a list on another workspace\'s board: the board\'s 404, by client id and by database id; nothing changes', async () => {
    const t = await team();
    const manish = await person('Manish', 5);
    await workspaceOf(manish, 'elsewhere');
    const theirToken = await signIn(manish);
    const theirBoard = (await request(app).post('/api/boards').set('Authorization', `Bearer ${theirToken}`).send({ name: 'Theirs', template: 'blank' }).expect(201)).body.data;
    await request(app).post(`/api/boards/${theirBoard.id}/lists`).set('Authorization', `Bearer ${theirToken}`).send({ id: 'list_theirs', name: 'Theirs', clientMutationId: mid() }).expect(200);
    const theirTemplate = await List.findOne({ board: theirBoard.id, name: 'List 1' });
    for (const id of ['list_theirs', String(theirTemplate._id)]) {
      expect((await patchList(t.tokens.owner, id, { name: 'Mine now', clientMutationId: mid() }).expect(404)).body).toEqual(BOARD_GONE);
    }
    expect((await List.findOne({ clientId: 'list_theirs' })).name).toBe('Theirs');
    expect((await List.findById(theirTemplate._id)).name).toBe('List 1');
  });

  test('a Viewer: 403 on a board not shared with them, and on one that is', async () => {
    const t = await team();
    expect((await patchList(t.tokens.viewer, t.qa, { archived: true, clientMutationId: mid() }).expect(403)).body).toEqual(NO_PERMISSION);
    await Board.updateOne({ _id: t.board.id }, { $addToSet: { viewers: t.viewer._id } });
    expect((await patchList(t.tokens.viewer, t.qa, { archived: true, clientMutationId: mid() }).expect(403)).body).toEqual(NO_PERMISSION);
    expect((await stored(t)).archived).toBe(false);
  });

  test('a member removed from the workspace: 403; one whose active workspace changed: the board\'s 404', async () => {
    const t = await team();
    await Membership.deleteOne({ user: t.member._id });
    expect((await patchList(t.tokens.member, t.qa, { name: 'X', clientMutationId: mid() }).expect(403)).body).toEqual({ success: false, message: 'Join a workspace first.' });
    const manish = await person('Manish', 5);
    const other = await workspaceOf(manish, 'elsewhere');
    await Membership.create({ user: t.admin._id, workspace: other._id, role: 'member' });
    await User.updateOne({ _id: t.admin._id }, { activeWorkspace: other._id });
    expect((await patchList(t.tokens.admin, t.qa, { name: 'X', clientMutationId: mid() }).expect(404)).body).toEqual(BOARD_GONE);
    expect((await stored(t)).name).toBe('QA');
  });
});

describe('PATCH /api/lists/:id: repeats and concurrency', () => {
  test('the same clientMutationId and body: the original answer, no second change, no new version', async () => {
    const t = await team();
    const sent = { name: 'Renamed', clientMutationId: mid() };
    const first = (await patchList(t.tokens.owner, t.qa, sent).expect(200)).body;
    const version = await boardVersion(t.board.id);
    await patchList(t.tokens.owner, t.qa, { name: 'Later', clientMutationId: mid() }).expect(200);
    expect((await patchList(t.tokens.owner, t.qa, sent).expect(200)).body).toEqual(first);
    expect((await stored(t)).name).toBe('Later'); // the repeat did not apply again
    expect(await boardVersion(t.board.id)).toBe(version + 1);
  });

  test('the same empty change repeated: one version step', async () => {
    const t = await team();
    const sent = { clientMutationId: mid() };
    const before = await boardVersion(t.board.id);
    await patchList(t.tokens.owner, t.qa, sent).expect(200);
    await patchList(t.tokens.owner, t.qa, sent).expect(200);
    expect(await boardVersion(t.board.id)).toBe(before + 1);
  });

  test('the same clientMutationId with a different body: 409', async () => {
    const t = await team();
    const sent = { name: 'Renamed', clientMutationId: mid() };
    await patchList(t.tokens.owner, t.qa, sent).expect(200);
    expect((await patchList(t.tokens.owner, t.qa, { ...sent, name: 'Other' }).expect(409)).body).toEqual(REUSED);
    expect((await stored(t)).name).toBe('Renamed');
  });

  test('a repeat checks access again', async () => {
    const t = await team();
    const sent = { name: 'Renamed', clientMutationId: mid() };
    await patchList(t.tokens.member, t.qa, sent).expect(200);
    await Membership.updateOne({ user: t.member._id }, { role: 'viewer' });
    expect((await patchList(t.tokens.member, t.qa, sent).expect(403)).body).toEqual(NO_PERMISSION);
  });

  test('a repeat after its list was replaced by a template still gets the original answer; others get 404', async () => {
    const t = await team();
    const sent = { name: 'Renamed', clientMutationId: mid() };
    const first = (await patchList(t.tokens.owner, t.qa, sent).expect(200)).body;
    await request(app).post(`/api/boards/${t.board.id}/template`).set('Authorization', `Bearer ${t.tokens.owner}`).send({ template: 'blank' }).expect(200);
    expect((await patchList(t.tokens.owner, t.qa, sent).expect(200)).body).toEqual(first);
    expect((await patchList(t.tokens.owner, t.qa, { ...sent, name: 'Other' }).expect(409)).body).toEqual(REUSED);
    expect((await patchList(t.tokens.owner, t.qa, { name: 'New', clientMutationId: mid() }).expect(404)).body).toEqual(LIST_GONE);
    // ...and only while the person may still edit that board.
    await Membership.updateOne({ user: t.owner._id }, { role: 'viewer' });
    expect((await patchList(t.tokens.owner, t.qa, sent).expect(403)).body).toEqual(NO_PERMISSION);
  });

  test('the same request five times at once: applied once, one version step, the same answer', async () => {
    const t = await team();
    for (let round = 0; round < 3; round += 1) {
      const before = await boardVersion(t.board.id);
      const sent = { name: `Round ${round}`, clientMutationId: mid() };
      const responses = await Promise.all(Array.from({ length: 5 }, () => patchList(t.tokens.owner, t.qa, sent)));
      expect(responses.every((r) => r.status === 200)).toBe(true);
      expect(new Set(responses.map((r) => JSON.stringify(r.body))).size).toBe(1);
      expect(await boardVersion(t.board.id)).toBe(before + 1);
    }
  });

  test('ten different changes at once: ten versions, each answer\'s version distinct, the list ends as one of them', async () => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    const names = Array.from({ length: 10 }, (_, i) => `Name ${i}`);
    const responses = await Promise.all(names.map((name, i) => patchList(i % 2 ? t.tokens.admin : t.tokens.owner, t.qa, { name, clientMutationId: mid() })));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    const versions = responses.map((r) => r.body.data.version).sort((a, b) => a - b);
    expect(versions).toEqual(Array.from({ length: 10 }, (_, i) => before + 1 + i));
    expect(names).toContain((await stored(t)).name);
    expect((await stored(t)).__v).toBe(10);
  });
});

describe('PATCH /api/lists/:id: a failed step is undone (no transactions)', () => {
  test.each([
    ['the board version', () => jest.spyOn(Board, 'findOneAndUpdate').mockRejectedValueOnce(new Error('disk full'))],
    ['the list update', () => jest.spyOn(List, 'findOneAndUpdate').mockRejectedValueOnce(new Error('disk full'))],
    ['reading the list back', () => jest.spyOn(List, 'findById').mockImplementationOnce(() => ({ session: () => Promise.reject(new Error('disk full')) }))],
    ['the repeat record', () => jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'))],
  ])('%s fails: 500, the list as it was, no remembered answer, the version never lower; a retry works', async (_, fail) => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    const sent = { name: 'Renamed', archived: true, clientMutationId: mid() };
    fail();
    expect((await patchList(t.tokens.owner, t.qa, sent).expect(500)).body).toEqual(HIDDEN);
    expect(await stored(t)).toMatchObject({ name: 'QA', archived: false, __v: 0 });
    expect(await MutationRecord.exists({ clientMutationId: sent.clientMutationId })).toBeNull();
    expect(await boardVersion(t.board.id)).toBeGreaterThanOrEqual(before);
    jest.restoreAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { list, version } = (await patchList(t.tokens.owner, t.qa, sent).expect(200)).body.data;
    expect(list).toMatchObject({ name: 'Renamed', archived: true });
    expect(version).toBe(await boardVersion(t.board.id));
  });

  test('another request changes the list before the undo: its change is kept, not reverted', async () => {
    const t = await team();
    jest.spyOn(MutationRecord, 'updateOne').mockImplementationOnce(async () => {
      // Another person's rename lands after ours and before our last step fails.
      await patchList(t.tokens.admin, t.qa, { name: 'Theirs', clientMutationId: mid() }).expect(200);
      throw new Error('disk full');
    });
    await patchList(t.tokens.owner, t.qa, { name: 'Mine', archived: true, clientMutationId: mid() }).expect(500);
    expect(await stored(t)).toMatchObject({ name: 'Theirs', archived: true });
  });

  test('an empty change that fails: nothing to undo on the list, no remembered answer', async () => {
    const t = await team();
    const sent = { clientMutationId: mid() };
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
    await patchList(t.tokens.owner, t.qa, sent).expect(500);
    expect(await stored(t)).toMatchObject({ name: 'QA', __v: 0 });
    expect(await MutationRecord.exists({ clientMutationId: sent.clientMutationId })).toBeNull();
  });
});
