import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, List, Membership, MutationRecord, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { MIN_GAP } from '../../src/services/cardService.js';
import { useTestDatabase } from '../setup/database.js';

// The in-memory server is standalone, so these tests cover the path without transactions:
// a failed step is undone by hand. cardTransactions.test.js covers the other path.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
// Each test signs in four people and builds a board through the API, which can take more than
// Jest's default 5 seconds when every suite runs at once.
jest.setTimeout(20_000);

const NO_PERMISSION = { success: false, message: "You don't have permission to do that." };
const CARD_GONE = { success: false, message: 'This card does not exist or was removed.' };
const LIST_GONE = { success: false, message: 'That list no longer exists.' };
const BAD_POSITION = { success: false, message: 'The card position is not valid.' };
const HIDDEN = { success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) };
const REUSED = { success: false, message: 'This clientMutationId was already used for a different request.' };
const CARD_KEYS = ['assigneeIds', 'boardId', 'checklist', 'commentCount', 'completedAt', 'createdAt', 'dependencyIds', 'description', 'done', 'dueDate', 'id', 'labels', 'listId', 'position', 'priority', 'startDate', 'title', 'updatedAt', 'version'];

let passwordHash;
let errors;
let seq = 0;
const mid = () => { seq += 1; return `m_${seq}`; };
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
  return (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
}
async function workspaceOf(owner, slug, others = []) {
  const workspace = await Workspace.create({ name: `Space ${slug}`, slug, badge: 'SP', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], ...others]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  return workspace;
}
const auth = (call, token) => (token ? call.set('Authorization', `Bearer ${token}`) : call);
const api = {
  board: (token, body) => auth(request(app).post('/api/boards'), token).send(body),
  open: (token, id) => auth(request(app).get(`/api/boards/${id}`), token),
  add: (token, boardId, body) => auth(request(app).post(`/api/boards/${boardId}/cards`), token).send(body),
  edit: (token, id, body) => auth(request(app).patch(`/api/cards/${id}`), token).send(body),
  move: (token, id, body) => auth(request(app).patch(`/api/cards/${id}/move`), token).send(body),
};

// A Sprint board made through the API, with cards A, B and C in "To do" at 1, 2 and 3.
async function team() {
  const [owner, admin, member, viewer] = await Promise.all([person('Tirth', 1), person('Aadarsh', 2), person('Mimansa', 3), person('Priyanka', 4)]);
  const workspace = await workspaceOf(owner, 'team-3', [[admin, 'admin'], [member, 'member'], [viewer, 'viewer']]);
  const tokens = Object.fromEntries(await Promise.all(Object.entries({ owner, admin, member, viewer }).map(async ([k, u]) => [k, await signIn(u)])));
  const board = (await api.board(tokens.owner, { name: 'Sprint', template: 'sprint' }).expect(201)).body.data;
  const lists = Object.fromEntries((await api.open(tokens.owner, board.id)).body.data.lists.map((l) => [l.name, l.id]));
  const cards = {};
  for (const title of ['A', 'B', 'C']) {
    cards[title] = (await api.add(tokens.owner, board.id, { listId: lists['To do'], title, position: 1, clientMutationId: mid() }).expect(201)).body.data.card;
  }
  return { owner, admin, member, viewer, workspace, tokens, board, lists, cards };
}
const move = (t, title, listName, position, extra = {}) => ({ listId: t.lists[listName], position, clientMutationId: mid(), ...extra });
const boardVersion = async (id) => (await Board.findById(id)).version;
// The order the board shows: by position, then id, as the frontend sorts.
async function order(t, listName) {
  const { body } = await api.open(t.tokens.owner, t.board.id);
  return body.data.cards.filter((c) => c.listId === t.lists[listName])
    .sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1)).map((c) => [c.title, c.position]);
}

describe('PATCH /api/cards/:id/move: moving', () => {
  test('moves a card to the start of its list and answers { card, version } in the board shape', async () => {
    const t = await team();
    const response = await api.move(t.tokens.member, t.cards.C.id, move(t, 'C', 'To do', 0.5));
    expect(response.status).toBe(200);
    const saved = await Card.findOne({ displayId: t.cards.C.id });
    expect(response.body).toEqual({
      success: true,
      message: 'OK',
      data: { card: { ...t.cards.C, position: 0.5, version: 2, updatedAt: saved.updatedAt.toISOString() }, version: 5 },
    });
    expect(Object.keys(response.body.data.card).sort()).toEqual(CARD_KEYS);
    expect(JSON.stringify(response.body)).not.toMatch(/_id|__v|displayId|requestHash/);
    expect(await order(t, 'To do')).toEqual([['C', 0.5], ['A', 1], ['B', 2]]);
    expect(await boardVersion(t.board.id)).toBe(5); // 1 new board, 3 cards, 1 move
  });

  test('moves a card to the middle and to the end of its list', async () => {
    const t = await team();
    await api.move(t.tokens.owner, t.cards.A.id, move(t, 'A', 'To do', 2.5)).expect(200);
    expect(await order(t, 'To do')).toEqual([['B', 2], ['A', 2.5], ['C', 3]]);
    await api.move(t.tokens.owner, t.cards.B.id, move(t, 'B', 'To do', 4)).expect(200);
    expect(await order(t, 'To do')).toEqual([['A', 2.5], ['C', 3], ['B', 4]]);
  });

  test('moves a card to another list, at its start, middle or end, and reports "done" by the list stage', async () => {
    const t = await team();
    const { body } = await api.move(t.tokens.admin, t.cards.A.id, move(t, 'A', 'Done', 1)).expect(200);
    expect(body.data.card).toMatchObject({ listId: t.lists.Done, position: 1, done: true, version: 2 });
    await api.move(t.tokens.admin, t.cards.B.id, move(t, 'B', 'Done', 0.5)).expect(200);
    await api.move(t.tokens.admin, t.cards.C.id, move(t, 'C', 'Done', 0.75)).expect(200);
    expect(await order(t, 'Done')).toEqual([['B', 0.5], ['C', 0.75], ['A', 1]]);
    expect(await order(t, 'To do')).toEqual([]);
    const back = await api.move(t.tokens.admin, t.cards.A.id, move(t, 'A', 'Review', 1)).expect(200);
    expect(back.body.data.card).toMatchObject({ listId: t.lists.Review, done: false, version: 3 });
  });

  test('every move raises the card version and the board version by exactly one', async () => {
    const t = await team();
    const start = await boardVersion(t.board.id);
    for (let i = 1; i <= 3; i += 1) {
      const { body } = await api.move(t.tokens.owner, t.cards.A.id, move(t, 'A', i % 2 ? 'Review' : 'To do', 10 + i)).expect(200);
      expect(body.data.card.version).toBe(1 + i);
      expect(body.data.version).toBe(start + i);
    }
  });

  test('accepts a list by the id the client gave it', async () => {
    const t = await team();
    await List.create({ board: t.board.id, clientId: 'list_client-1', name: 'Added', position: 6 });
    const { body } = await api.move(t.tokens.owner, t.cards.A.id, { listId: 'list_client-1', position: 1, clientMutationId: mid() }).expect(200);
    expect(body.data.card.listId).toBe('list_client-1');
  });
});

describe('PATCH /api/cards/:id/move: renumbering', () => {
  test('a card dropped on the same position as another renumbers the list 1, 2, 3 and raises the version once more', async () => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    const { body } = await api.move(t.tokens.owner, t.cards.C.id, move(t, 'C', 'To do', 1)).expect(200);
    // A (TND-1) and C (TND-3) tie at 1; ties go by id, so A stays first.
    expect(await order(t, 'To do')).toEqual([['A', 1], ['C', 2], ['B', 3]]);
    expect(body.data.card.position).toBe(2);
    expect(body.data.version).toBe(before + 2);
    expect(await boardVersion(t.board.id)).toBe(before + 2);
  });

  test('so does a gap smaller than the frontend allows', async () => {
    const t = await team();
    await api.move(t.tokens.owner, t.cards.C.id, move(t, 'C', 'To do', 1 + MIN_GAP / 2)).expect(200);
    expect(await order(t, 'To do')).toEqual([['A', 1], ['C', 2], ['B', 3]]);
    expect(MIN_GAP).toBe(1e-6);
  });

  test('a gap of exactly the minimum is left alone', async () => {
    const t = await team();
    // 2e-6 - 1e-6 is exactly 1e-6 in floating point, so this is the boundary itself.
    await api.move(t.tokens.owner, t.cards.B.id, move(t, 'B', 'To do', MIN_GAP)).expect(200);
    const before = await boardVersion(t.board.id);
    const { body } = await api.move(t.tokens.owner, t.cards.C.id, move(t, 'C', 'To do', 2 * MIN_GAP)).expect(200);
    expect(2 * MIN_GAP - MIN_GAP).toBe(MIN_GAP);
    expect(body.data.version).toBe(before + 1);
    expect(await order(t, 'To do')).toEqual([['B', MIN_GAP], ['C', 2 * MIN_GAP], ['A', 1]]);
  });

  test('only the destination list is renumbered; card versions are not raised by it', async () => {
    const t = await team();
    await Card.create({ board: t.board.id, list: t.lists.Review, position: 7, title: 'R' });
    await api.move(t.tokens.owner, t.cards.A.id, move(t, 'A', 'Review', 7)).expect(200);
    expect(await order(t, 'Review')).toEqual([['A', 1], ['R', 2]]);
    expect(await order(t, 'To do')).toEqual([['B', 2], ['C', 3]]);
    expect((await Card.findOne({ displayId: t.cards.B.id })).version).toBe(1);
  });
});

describe('PATCH /api/cards/:id/move: who may move', () => {
  test('refuses a request without a valid access token, and an unverified account', async () => {
    const t = await team();
    for (const token of [null, 'not.a.jwt']) expect((await api.move(token, t.cards.A.id, move(t, 'A', 'Done', 1))).status).toBe(401);
    await User.updateOne({ _id: t.member._id }, { verified: false });
    const response = await api.move(t.tokens.member, t.cards.A.id, move(t, 'A', 'Done', 1));
    expect(response.status).toBe(403);
    expect(response.body.data).toEqual({ unverified: true });
    expect((await Card.findOne({ displayId: t.cards.A.id })).version).toBe(1);
  });

  test('refuses a viewer, even one the board is shared with', async () => {
    const t = await team();
    expect((await api.move(t.tokens.viewer, t.cards.A.id, move(t, 'A', 'Done', 1))).body).toEqual(NO_PERMISSION);
    await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
    expect((await api.move(t.tokens.viewer, t.cards.A.id, move(t, 'A', 'Done', 1))).body).toEqual(NO_PERMISSION);
    expect(await order(t, 'Done')).toEqual([]);
  });

  test("reports another workspace's card, an unknown card and malformed ids as not found", async () => {
    const t = await team();
    const stranger = await person('Stranger', 6);
    const strangerToken = await signIn(stranger);
    const other = await workspaceOf(stranger, 'other');
    const theirBoard = (await api.board(strangerToken, { name: 'Theirs', template: 'blank' })).body.data;
    const theirList = (await api.open(strangerToken, theirBoard.id)).body.data.lists[0].id;
    // A stranger moving our card into their own list.
    expect((await api.move(strangerToken, t.cards.A.id, { listId: theirList, position: 1, clientMutationId: mid() })).body).toEqual(CARD_GONE);
    for (const id of ['TND-999', 'TND-0', String((await Card.findOne())._id), 'not-an-id']) {
      const response = await api.move(t.tokens.owner, id, move(t, 'A', 'Done', 1));
      expect(response.status).toBe(404);
      expect(response.body).toEqual(CARD_GONE);
    }
    expect(await Card.countDocuments({ list: theirList })).toBe(0);
    expect(other).toBeDefined();
  });

  test('refuses someone removed from the workspace', async () => {
    const t = await team();
    await Membership.deleteOne({ user: t.member._id });
    expect((await api.move(t.tokens.member, t.cards.A.id, move(t, 'A', 'Done', 1))).body).toEqual({ success: false, message: 'Join a workspace first.' });
  });
});

describe('PATCH /api/cards/:id/move: invalid destination and input', () => {
  test("refuses a list of another board or another workspace, or an unknown list, and frees the id", async () => {
    const t = await team();
    const second = (await api.board(t.tokens.owner, { name: 'Other', template: 'blank' })).body.data;
    const otherBoardList = (await api.open(t.tokens.owner, second.id)).body.data.lists[0].id;
    const stranger = await person('Stranger', 6);
    const foreign = await Board.create({ workspace: (await workspaceOf(stranger, 'other'))._id, name: 'Theirs' });
    const foreignList = await List.create({ board: foreign._id, clientId: 'list_theirs', name: 'L', position: 1 });
    const id = mid();
    const before = await boardVersion(t.board.id);
    for (const listId of [otherBoardList, String(foreignList._id), 'list_theirs', String(new mongoose.Types.ObjectId()), 'list_unknown']) {
      const response = await api.move(t.tokens.owner, t.cards.A.id, { listId, position: 1, clientMutationId: id });
      expect(response.status).toBe(400);
      expect(response.body).toEqual(LIST_GONE);
    }
    expect(await Card.findOne({ displayId: t.cards.A.id })).toMatchObject({ position: 1, version: 1 });
    expect(await MutationRecord.countDocuments({ clientMutationId: id })).toBe(0);
    expect(await boardVersion(t.board.id)).toBe(before);
  });

  test.each([
    [{ listId: undefined }, LIST_GONE.message],
    [{ listId: 5 }, LIST_GONE.message],
    [{ listId: { $ne: null } }, LIST_GONE.message],
    [{ position: undefined }, BAD_POSITION.message],
    [{ position: '1' }, BAD_POSITION.message],
    [{ position: null }, BAD_POSITION.message],
    [{ position: [1] }, BAD_POSITION.message],
    [{ clientMutationId: undefined }, 'Every change needs a valid clientMutationId.'],
    [{ clientMutationId: 'has space' }, 'Every change needs a valid clientMutationId.'],
    ...['boardId', 'workspaceId', 'version', 'beforeId', 'title', 'list'].map((field) => [{ [field]: 'x' }, `Unsupported field: ${field}.`]),
  ])('refuses %j with 400, and moves nothing', async (overrides, message) => {
    const t = await team();
    const response = await api.move(t.tokens.owner, t.cards.A.id, move(t, 'A', 'Done', 1, overrides));
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ success: false, message });
    expect(await Card.findOne({ displayId: t.cards.A.id })).toMatchObject({ position: 1, version: 1 });
  });

  test('refuses a body that is not an object', async () => {
    const t = await team();
    expect((await api.move(t.tokens.owner, t.cards.A.id, [1])).body).toEqual({ success: false, message: 'Check the form and try again.' });
  });
});

describe('PATCH /api/cards/:id/move: repeats and concurrency', () => {
  test('the same clientMutationId and body again returns the original response and moves once', async () => {
    const t = await team();
    const body = move(t, 'A', 'Done', 1);
    const first = await api.move(t.tokens.owner, t.cards.A.id, body).expect(200);
    await api.move(t.tokens.owner, t.cards.A.id, move(t, 'A', 'Review', 1)).expect(200); // moved on since
    const again = await api.move(t.tokens.owner, t.cards.A.id, body);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(await Card.findOne({ displayId: t.cards.A.id })).toMatchObject({ version: 3 });
    expect((await Card.findOne({ displayId: t.cards.A.id })).list.toString()).toBe(t.lists.Review);
  });

  test('the same id with a different destination, or on another route, is refused with 409', async () => {
    const t = await team();
    const body = move(t, 'A', 'Done', 1);
    await api.move(t.tokens.owner, t.cards.A.id, body).expect(200);
    expect((await api.move(t.tokens.owner, t.cards.A.id, { ...body, position: 2 })).body).toEqual(REUSED);
    expect((await api.move(t.tokens.owner, t.cards.B.id, body)).body).toEqual(REUSED);
    expect((await api.edit(t.tokens.owner, t.cards.A.id, { changes: { title: 'x' }, clientMutationId: body.clientMutationId })).body).toEqual(REUSED);
    expect(await Card.findOne({ displayId: t.cards.A.id })).toMatchObject({ position: 1, version: 2 });
  });

  test('concurrent copies of one move apply it once', async () => {
    const t = await team();
    const body = move(t, 'A', 'Done', 1);
    const before = await boardVersion(t.board.id);
    const responses = await Promise.all(Array.from({ length: 5 }, () => api.move(t.tokens.owner, t.cards.A.id, body)));
    expect(new Set(responses.map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect((await Card.findOne({ displayId: t.cards.A.id })).version).toBe(2);
    expect(await boardVersion(t.board.id)).toBe(before + 1);
  });

  test('cards moved at the same moment to the same spot never end up sharing a position', async () => {
    const t = await team();
    const responses = await Promise.all(['A', 'B', 'C'].map((title, i) => api.move([t.tokens.owner, t.tokens.admin, t.tokens.member][i], t.cards[title].id, move(t, title, 'Review', 1))));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    const positions = (await order(t, 'Review')).map(([, position]) => position);
    expect(positions).toHaveLength(3);
    expect(new Set(positions).size).toBe(3);
  });

  test('concurrent moves of one card each count once, and the card ends in one of the destinations', async () => {
    const t = await team();
    const responses = await Promise.all(['Review', 'Done', 'Backlog'].map((name, i) => api.move(t.tokens.owner, t.cards.A.id, move(t, 'A', name, 50 + i))));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    const saved = await Card.findOne({ displayId: t.cards.A.id });
    expect(saved.version).toBe(4);
    expect([t.lists.Review, t.lists.Done, t.lists.Backlog]).toContain(String(saved.list));
  });
});

describe('PATCH /api/cards/:id/move: failures leave nothing behind (no transactions)', () => {
  test('a failed card write keeps the version it raised and frees the id for a retry', async () => {
    const t = await team();
    const body = move(t, 'A', 'Done', 1);
    const before = await boardVersion(t.board.id);
    jest.spyOn(Card, 'findOneAndUpdate').mockRejectedValueOnce(new Error('disk full at 10.0.0.5'));
    const response = await api.move(t.tokens.owner, t.cards.A.id, body);
    expect(response.status).toBe(500);
    expect(response.body).toEqual(HIDDEN);
    expect(await boardVersion(t.board.id)).toBe(before + 1); // raised, never lowered
    expect(await Card.findOne({ displayId: t.cards.A.id })).toMatchObject({ position: 1, version: 1 });
    expect(await MutationRecord.countDocuments({ clientMutationId: body.clientMutationId })).toBe(0);
    await api.move(t.tokens.owner, t.cards.A.id, body).expect(200);
  });

  test('a failure after renumbering puts the card back and keeps both versions it raised', async () => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    jest.spyOn(MutationRecord, 'updateOne').mockResolvedValueOnce({ modifiedCount: 0 });
    expect((await api.move(t.tokens.owner, t.cards.A.id, move(t, 'A', 'To do', 2))).body).toEqual(HIDDEN);
    const saved = await Card.findOne({ displayId: t.cards.A.id });
    expect(String(saved.list)).toBe(t.lists['To do']);
    expect(saved).toMatchObject({ position: 1, version: 1 });
    expect(await boardVersion(t.board.id)).toBe(before + 2); // both raises kept, never lowered
    // The renumbering is left: it kept the order.
    expect((await order(t, 'To do')).map(([title]) => title)).toEqual(['A', 'B', 'C']);
  });

  test('the undo never overwrites a later change by someone else', async () => {
    const t = await team();
    jest.spyOn(Card, 'find').mockImplementationOnce(() => { throw new Error('connection reset'); });
    const original = Card.findOneAndUpdate.bind(Card);
    jest.spyOn(Card, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      await Card.updateOne({ displayId: t.cards.A.id }, { $set: { title: 'Theirs' }, $inc: { version: 1 } }); // someone else, in between
      return result;
    });
    expect((await api.move(t.tokens.owner, t.cards.A.id, move(t, 'A', 'Done', 1))).body).toEqual(HIDDEN);
    const saved = await Card.findOne({ displayId: t.cards.A.id });
    expect(saved).toMatchObject({ title: 'Theirs', version: 3 });
    expect(String(saved.list)).toBe(t.lists.Done);
  });

  test('a card removed while it was being moved gives 404 and keeps the version it raised', async () => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    jest.spyOn(Card, 'findOneAndUpdate').mockResolvedValueOnce(null);
    expect((await api.move(t.tokens.owner, t.cards.A.id, move(t, 'A', 'Done', 1))).body).toEqual(CARD_GONE);
    expect(await boardVersion(t.board.id)).toBe(before + 1); // raised, never lowered
  });

  test('if the undo itself fails, the original error is still hidden and the failure is logged', async () => {
    const t = await team();
    jest.spyOn(Card, 'find').mockImplementationOnce(() => { throw new Error('first failure'); });
    jest.spyOn(Card, 'updateOne').mockRejectedValueOnce(new Error('second failure'));
    expect((await api.move(t.tokens.owner, t.cards.A.id, move(t, 'A', 'Done', 1))).body).toEqual(HIDDEN);
    expect(errors.mock.calls.map((a) => String(a[0]?.message ?? a[0]))).toContain('Could not undo a failed card write: second failure');
  });
});

describe('card creation and editing still work alongside moves', () => {
  test('a card added after moves goes after every card in its list; a moved card can be edited', async () => {
    const t = await team();
    await api.move(t.tokens.owner, t.cards.A.id, move(t, 'A', 'To do', 40.5)).expect(200);
    const added = await api.add(t.tokens.owner, t.board.id, { listId: t.lists['To do'], title: 'D', position: 1, clientMutationId: mid() }).expect(201);
    expect(added.body.data.card.position).toBe(42);
    const edited = await api.edit(t.tokens.owner, t.cards.A.id, { changes: { priority: 'urgent' }, clientMutationId: mid() }).expect(200);
    expect(edited.body.data.card).toMatchObject({ position: 40.5, priority: 'urgent', version: 3 });
    expect((await order(t, 'To do')).map(([title]) => title)).toEqual(['B', 'C', 'A', 'D']);
  });

  test('moving a card into a renumbered list and adding another keeps positions distinct', async () => {
    const t = await team();
    await api.move(t.tokens.owner, t.cards.C.id, move(t, 'C', 'To do', 1)).expect(200); // renumbers
    await api.add(t.tokens.owner, t.board.id, { listId: t.lists['To do'], title: 'D', position: 1, clientMutationId: mid() }).expect(201);
    const positions = (await order(t, 'To do')).map(([, p]) => p);
    expect(new Set(positions).size).toBe(positions.length);
  });
});
