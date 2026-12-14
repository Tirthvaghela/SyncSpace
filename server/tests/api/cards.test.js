import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, Counter, List, Membership, MutationRecord, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { supportsTransactions } from '../../src/services/workspaceService.js';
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
const BOARD_GONE = { success: false, message: 'This board does not exist or was removed.' };
const CARD_GONE = { success: false, message: 'This card does not exist or was removed.' };
const LIST_GONE = { success: false, message: 'That list no longer exists.' };
const HIDDEN = { success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) };
const REUSED = { success: false, message: 'This clientMutationId was already used for a different request.' };
const CARD_KEYS = ['assigneeIds', 'boardId', 'checklist', 'commentCount', 'completedAt', 'createdAt', 'dependencyIds', 'description', 'done', 'dueDate', 'id', 'labels', 'listId', 'position', 'priority', 'startDate', 'title', 'updatedAt', 'version'];
const PRIVATE = /_id|__v|"board"|"list"|assignees"|dependencies"|displayId|requestHash|clientMutationId|passwordHash|viewers/;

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
const auth = (call, token) => (token ? call.set('Authorization', `Bearer ${token}`) : call);
const addCard = (token, boardId, body) => auth(request(app).post(`/api/boards/${boardId}/cards`), token).send(body);
const editCard = (token, id, body) => auth(request(app).patch(`/api/cards/${id}`), token).send(body);
const openBoard = (token, id) => auth(request(app).get(`/api/boards/${id}`), token);

// A team with a Sprint board made through the API, so its lists are exactly the template's.
async function team() {
  const [owner, admin, member, viewer] = await Promise.all([person('Tirth', 1), person('Aadarsh', 2), person('Mimansa', 3), person('Priyanka', 4)]);
  const workspace = await workspaceOf(owner, 'team-3', [[admin, 'admin'], [member, 'member'], [viewer, 'viewer']]);
  const tokens = Object.fromEntries(await Promise.all(Object.entries({ owner, admin, member, viewer }).map(async ([k, u]) => [k, await signIn(u)])));
  const board = (await request(app).post('/api/boards').set('Authorization', `Bearer ${tokens.owner}`).send({ name: 'Sprint', template: 'sprint' }).expect(201)).body.data;
  const lists = Object.fromEntries((await openBoard(tokens.owner, board.id)).body.data.lists.map((l) => [l.name, l.id]));
  return { owner, admin, member, viewer, workspace, tokens, board, lists };
}
const newCard = (t, overrides = {}) => ({ listId: t.lists['To do'], title: 'Write tests', position: 1, clientMutationId: mid(), ...overrides });
const boardVersion = async (id) => (await Board.findById(id)).version;

describe('POST /api/boards/:id/cards: creating', () => {
  test('creates the card and answers 201 with { card, version } in exactly the shape the board reads', async () => {
    const t = await team();
    const response = await addCard(t.tokens.member, t.board.id, newCard(t, { title: '  Write tests  ' }));
    expect(response.status).toBe(201);
    const saved = await Card.findOne();
    expect(response.body).toEqual({
      success: true,
      message: 'OK',
      data: {
        card: {
          id: 'TND-1', boardId: t.board.id, listId: t.lists['To do'], position: 1, title: 'Write tests', description: '', priority: 'medium',
          labels: [], assigneeIds: [String(t.member._id)], startDate: null, dueDate: null, dependencyIds: [], checklist: [], version: 1,
          createdAt: saved.createdAt.toISOString(), updatedAt: saved.updatedAt.toISOString(), done: false, completedAt: null, commentCount: 0,
        },
        version: 2,
      },
    });
    expect(Object.keys(response.body.data.card).sort()).toEqual(CARD_KEYS);
    expect(JSON.stringify(response.body)).not.toMatch(PRIVATE);
    expect(await boardVersion(t.board.id)).toBe(2);
    // The same card is what the board screen loads afterwards.
    expect((await openBoard(t.tokens.owner, t.board.id)).body.data.cards).toEqual([response.body.data.card]);
  });

  test('gives every card the next display id from the "card" counter, across boards', async () => {
    const t = await team();
    const other = (await request(app).post('/api/boards').set('Authorization', `Bearer ${t.tokens.owner}`).send({ name: 'Bugs', template: 'bugs' })).body.data;
    const otherList = (await openBoard(t.tokens.owner, other.id)).body.data.lists[0].id;
    const ids = [];
    for (const [boardId, listId] of [[t.board.id, t.lists.Backlog], [other.id, otherList], [t.board.id, t.lists.Done]]) {
      ids.push((await addCard(t.tokens.owner, boardId, newCard(t, { listId }))).body.data.card.id);
    }
    expect(ids).toEqual(['TND-1', 'TND-2', 'TND-3']);
    expect((await Counter.findById('card')).seq).toBe(3);
  });

  test('places each card after every card already in its list, whatever position the client sent', async () => {
    const t = await team();
    const positions = [];
    for (const position of [1, 0.5, 1e9]) positions.push((await addCard(t.tokens.owner, t.board.id, newCard(t, { position }))).body.data.card.position);
    expect(positions).toEqual([1, 2, 3]);
    // A card at a fractional position (for example after a move) is respected too.
    await Card.create({ board: t.board.id, list: t.lists['To do'], position: 7.5, title: 'Moved here' });
    expect((await addCard(t.tokens.owner, t.board.id, newCard(t))).body.data.card.position).toBe(9);
    // Other lists count separately.
    expect((await addCard(t.tokens.owner, t.board.id, newCard(t, { listId: t.lists.Review }))).body.data.card.position).toBe(1);
  });

  test('cards added at the same moment get different positions and display ids', async () => {
    const t = await team();
    const responses = await Promise.all(Array.from({ length: 8 }, (_, i) => addCard([t.tokens.owner, t.tokens.member][i % 2], t.board.id, newCard(t, { title: `Card ${i}` }))));
    expect(responses.every((r) => r.status === 201)).toBe(true);
    const cards = responses.map((r) => r.body.data.card);
    expect(new Set(cards.map((c) => c.position)).size).toBe(8);
    expect(new Set(cards.map((c) => c.id)).size).toBe(8);
    expect(cards.map((c) => c.position).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(await boardVersion(t.board.id)).toBe(9);
  });

  test('a card added to a "done" list is done', async () => {
    const t = await team();
    expect((await addCard(t.tokens.owner, t.board.id, newCard(t, { listId: t.lists.Done }))).body.data.card.done).toBe(true);
  });

  test('accepts a list by the id the client gave it', async () => {
    const t = await team();
    await List.create({ board: t.board.id, clientId: 'list_client-1', name: 'Added', position: 6 });
    const { body } = await addCard(t.tokens.owner, t.board.id, newCard(t, { listId: 'list_client-1' })).expect(201);
    expect(body.data.card.listId).toBe('list_client-1');
  });

  test('owners, admins and members may add cards', async () => {
    const t = await team();
    for (const who of ['owner', 'admin', 'member']) await addCard(t.tokens[who], t.board.id, newCard(t)).expect(201);
    expect(await Card.countDocuments()).toBe(3);
  });
});

describe('POST /api/boards/:id/cards: who may add', () => {
  test('refuses a request without a valid access token', async () => {
    const t = await team();
    for (const token of [null, 'not.a.jwt']) {
      const response = await addCard(token, t.board.id, newCard(t));
      expect(response.status).toBe(401);
      expect(response.body).toEqual({ success: false, message: 'Your session has ended. Log in again.' });
    }
    expect(await Card.countDocuments()).toBe(0);
  });

  test('refuses an unverified account', async () => {
    const t = await team();
    await User.updateOne({ _id: t.member._id }, { verified: false });
    const response = await addCard(t.tokens.member, t.board.id, newCard(t));
    expect(response.status).toBe(403);
    expect(response.body.data).toEqual({ unverified: true });
    expect(await Card.countDocuments()).toBe(0);
  });

  test('refuses a viewer, even one the board is shared with', async () => {
    const t = await team();
    expect((await addCard(t.tokens.viewer, t.board.id, newCard(t))).body).toEqual(NO_PERMISSION);
    await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
    expect((await addCard(t.tokens.viewer, t.board.id, newCard(t))).body).toEqual(NO_PERMISSION);
    expect(await Card.countDocuments()).toBe(0);
    expect(await MutationRecord.countDocuments({ user: t.viewer._id })).toBe(0);
  });

  test("never adds to another workspace's board, an unknown board or a malformed id", async () => {
    const t = await team();
    const stranger = await person('Stranger', 6);
    const other = await workspaceOf(stranger, 'other');
    const foreign = await Board.create({ workspace: other._id, name: 'Theirs' });
    const foreignList = await List.create({ board: foreign._id, name: 'L', position: 1 });
    for (const id of [foreign._id, new mongoose.Types.ObjectId(), 'not-an-id', '{"$ne":null}']) {
      const response = await addCard(t.tokens.owner, encodeURIComponent(String(id)), newCard(t, { listId: String(foreignList._id) }));
      expect(response.status).toBe(404);
      expect(response.body).toEqual(BOARD_GONE);
    }
    expect(await Card.countDocuments()).toBe(0);
  });

  test('refuses someone removed from the workspace', async () => {
    const t = await team();
    await Membership.deleteOne({ user: t.member._id });
    expect((await addCard(t.tokens.member, t.board.id, newCard(t))).body).toEqual({ success: false, message: 'Join a workspace first.' });
  });
});

describe('POST /api/boards/:id/cards: lists and input', () => {
  test("refuses a list of another board, another workspace's list, or an unknown list, and frees the id", async () => {
    const t = await team();
    const second = (await request(app).post('/api/boards').set('Authorization', `Bearer ${t.tokens.owner}`).send({ name: 'Other', template: 'blank' })).body.data;
    const otherBoardList = (await openBoard(t.tokens.owner, second.id)).body.data.lists[0].id;
    const stranger = await person('Stranger', 6);
    const foreign = await Board.create({ workspace: (await workspaceOf(stranger, 'other'))._id, name: 'Theirs' });
    const foreignList = await List.create({ board: foreign._id, clientId: 'list_theirs', name: 'L', position: 1 });
    const id = mid();
    for (const listId of [otherBoardList, String(foreignList._id), 'list_theirs', String(new mongoose.Types.ObjectId()), 'list_unknown']) {
      const response = await addCard(t.tokens.owner, t.board.id, newCard(t, { listId, clientMutationId: id }));
      expect(response.status).toBe(400);
      expect(response.body).toEqual(LIST_GONE);
    }
    expect(await Card.countDocuments()).toBe(0);
    expect(await MutationRecord.countDocuments({ clientMutationId: id })).toBe(0);
    expect(await boardVersion(t.board.id)).toBe(1);
  });

  test.each([
    [{ title: undefined }, 'Give the card a title of up to 200 characters.'],
    [{ title: '   ' }, 'Give the card a title of up to 200 characters.'],
    [{ title: 'a'.repeat(201) }, 'Give the card a title of up to 200 characters.'],
    [{ title: 42 }, 'Give the card a title of up to 200 characters.'],
    [{ title: 'Line\nbreak' }, 'Give the card a title of up to 200 characters.'],
    [{ listId: undefined }, 'That list no longer exists.'],
    [{ listId: 7 }, 'That list no longer exists.'],
    [{ listId: { $ne: null } }, 'That list no longer exists.'],
    [{ listId: 'has space' }, 'That list no longer exists.'],
    [{ position: undefined }, 'The card position is not valid.'],
    [{ position: '1' }, 'The card position is not valid.'],
    [{ position: null }, 'The card position is not valid.'],
    [{ clientMutationId: undefined }, 'Every change needs a valid clientMutationId.'],
    [{ clientMutationId: 'has space' }, 'Every change needs a valid clientMutationId.'],
    [{ clientMutationId: 'x'.repeat(65) }, 'Every change needs a valid clientMutationId.'],
    [{ clientMutationId: 12 }, 'Every change needs a valid clientMutationId.'],
    ...['workspace', 'workspaceId', 'boardId', 'board', 'id', 'displayId', 'assigneeIds', 'version', 'createdBy', 'priority'].map((field) => [{ [field]: 'x' }, `Unsupported field: ${field}.`]),
  ])('refuses %j with 400, and adds nothing', async (overrides, message) => {
    const t = await team();
    const response = await addCard(t.tokens.owner, t.board.id, newCard(t, overrides));
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ success: false, message });
    expect(await Card.countDocuments()).toBe(0);
    expect(await boardVersion(t.board.id)).toBe(1);
  });

  test('refuses a body that is not an object', async () => {
    const t = await team();
    const response = await addCard(t.tokens.owner, t.board.id, [newCard(t)]);
    expect(response.body).toEqual({ success: false, message: 'Check the form and try again.' });
  });
});

describe('POST /api/boards/:id/cards: repeats', () => {
  test('the same clientMutationId and body again returns the original response, and adds nothing', async () => {
    const t = await team();
    const body = newCard(t);
    const first = await addCard(t.tokens.owner, t.board.id, body).expect(201);
    const again = await addCard(t.tokens.owner, t.board.id, body);
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(await Card.countDocuments()).toBe(1);
    expect(await boardVersion(t.board.id)).toBe(2);
  });

  test('the same clientMutationId with a different body or route is refused with 409', async () => {
    const t = await team();
    const body = newCard(t);
    const { body: first } = await addCard(t.tokens.owner, t.board.id, body).expect(201);
    expect((await addCard(t.tokens.owner, t.board.id, { ...body, title: 'Other' })).body).toEqual(REUSED);
    expect((await editCard(t.tokens.owner, first.data.card.id, { changes: { title: 'X' }, clientMutationId: body.clientMutationId })).body).toEqual(REUSED);
    expect(await Card.countDocuments()).toBe(1);
  });

  test('mutation ids are per person: another person may use the same id', async () => {
    const t = await team();
    const body = newCard(t);
    await addCard(t.tokens.owner, t.board.id, body).expect(201);
    await addCard(t.tokens.member, t.board.id, body).expect(201);
    expect(await Card.countDocuments()).toBe(2);
  });

  test('concurrent requests with the same clientMutationId add one card and all get its response', async () => {
    const t = await team();
    const body = newCard(t);
    const responses = await Promise.all(Array.from({ length: 5 }, () => addCard(t.tokens.owner, t.board.id, body)));
    expect(responses.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    expect(new Set(responses.map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect(await Card.countDocuments()).toBe(1);
    expect(await boardVersion(t.board.id)).toBe(2);
  });

  test('a repeat checks access again: a member demoted to viewer gets 403', async () => {
    const t = await team();
    const body = newCard(t);
    await addCard(t.tokens.member, t.board.id, body).expect(201);
    await Membership.updateOne({ user: t.member._id }, { role: 'viewer' });
    expect((await addCard(t.tokens.member, t.board.id, body)).body).toEqual(NO_PERMISSION);
  });
});

describe('POST /api/boards/:id/cards: failures leave nothing behind (no transactions)', () => {
  test('the test database is standalone, so the undo path runs', async () => {
    expect(await supportsTransactions()).toBe(false);
  });

  test('a failed card write keeps nothing, and the same clientMutationId works afterwards', async () => {
    const t = await team();
    const body = newCard(t);
    jest.spyOn(Card, 'create').mockRejectedValueOnce(new Error('disk full at 10.0.0.5'));
    const response = await addCard(t.tokens.owner, t.board.id, body);
    expect(response.status).toBe(500);
    expect(response.body).toEqual(HIDDEN);
    expect(await Card.countDocuments()).toBe(0);
    expect(await boardVersion(t.board.id)).toBe(1);
    expect(await MutationRecord.countDocuments({ clientMutationId: body.clientMutationId })).toBe(0);
    await addCard(t.tokens.owner, t.board.id, body).expect(201);
  });

  test('a failure after the board version was raised removes the card and keeps the version', async () => {
    const t = await team();
    jest.spyOn(MutationRecord, 'updateOne').mockResolvedValueOnce({ modifiedCount: 0 });
    expect((await addCard(t.tokens.owner, t.board.id, newCard(t))).body).toEqual(HIDDEN);
    expect(await Card.countDocuments()).toBe(0);
    expect(await boardVersion(t.board.id)).toBe(2); // raised, never lowered
  });

  test('a board removed while the card was being added gives 404 and keeps nothing', async () => {
    const t = await team();
    jest.spyOn(Board, 'findOneAndUpdate').mockResolvedValueOnce(null);
    expect((await addCard(t.tokens.owner, t.board.id, newCard(t))).body).toEqual(BOARD_GONE);
    expect(await Card.countDocuments()).toBe(0);
  });

  test('if the undo itself fails, the original error is still hidden and the failure is logged', async () => {
    const t = await team();
    jest.spyOn(Board, 'findOneAndUpdate').mockRejectedValueOnce(new Error('first failure'));
    jest.spyOn(Card, 'deleteOne').mockRejectedValueOnce(new Error('second failure'));
    expect((await addCard(t.tokens.owner, t.board.id, newCard(t))).body).toEqual(HIDDEN);
    expect(errors.mock.calls.map((a) => String(a[0]?.message ?? a[0]))).toContain('Could not undo a failed card write: second failure');
  });

  test('two first-time position counters colliding are retried', async () => {
    const t = await team();
    const original = Counter.collection.findOneAndUpdate.bind(Counter.collection);
    jest.spyOn(Counter.collection, 'findOneAndUpdate').mockRejectedValueOnce(Object.assign(new Error('E11000'), { code: 11000 })).mockImplementation(original);
    expect((await addCard(t.tokens.owner, t.board.id, newCard(t)).expect(201)).body.data.card.position).toBe(1);
  });

  test('a repeat waits for a request still running, and a repeat of one never finished gives 409', async () => {
    const t = await team();
    const body = newCard(t);
    await addCard(t.tokens.owner, t.board.id, body).expect(201);
    await MutationRecord.updateMany({ clientMutationId: body.clientMutationId }, { body: null }); // as if still running
    const response = await addCard(t.tokens.owner, t.board.id, body);
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ success: false, message: 'This change is still being saved. Try again in a moment.' });
    expect(await Card.countDocuments()).toBe(1);
  }, 15_000);

  test('gives up with 409 when the claim keeps disappearing', async () => {
    const t = await team();
    jest.spyOn(MutationRecord, 'create').mockRejectedValue(Object.assign(new Error('E11000'), { code: 11000 }));
    jest.spyOn(MutationRecord, 'findOne').mockResolvedValue(null);
    expect((await addCard(t.tokens.owner, t.board.id, newCard(t))).status).toBe(409);
  });

  test('gives up with 409 when the claimed request keeps failing', async () => {
    const t = await team();
    const ghost = { _id: new mongoose.Types.ObjectId(), requestHash: null, expiresAt: new Date(Date.now() + 60_000), body: null };
    jest.spyOn(MutationRecord, 'create').mockRejectedValue(Object.assign(new Error('E11000'), { code: 11000 }));
    jest.spyOn(MutationRecord, 'findOne').mockImplementation(async () => ghost);
    jest.spyOn(MutationRecord, 'findById').mockResolvedValue(null);
    // The fingerprint has to match for the request to wait on it.
    const { requestHash } = await import('../../src/services/mutationRecords.js');
    const body = newCard(t);
    const { clientMutationId, ...payload } = body;
    ghost.requestHash = requestHash('POST', `/boards/${t.board.id}/cards`, payload);
    const response = await addCard(t.tokens.owner, t.board.id, body);
    expect(response.status).toBe(409);
    expect(clientMutationId).toBeTruthy();
  });
});

describe('PATCH /api/cards/:id: editing', () => {
  async function withCard() {
    const t = await team();
    const { body } = await addCard(t.tokens.owner, t.board.id, newCard(t)).expect(201);
    return { ...t, card: body.data.card };
  }

  test('applies every editable field, normalized, and raises the card and board versions by one', async () => {
    const t = await withCard();
    const changes = {
      title: '  Renamed  ', description: '<p>Hello</p>', priority: 'urgent', dueDate: '2026-12-31', labels: ['frontend', 'ui'],
      assigneeIds: [String(t.member._id), String(t.viewer._id)], checklist: [{ id: 'k_1', text: ' Step one ', done: true }, { id: 'k_2', text: 'Two', done: false }],
    };
    const response = await editCard(t.tokens.admin, t.card.id, { changes, clientMutationId: mid() });
    expect(response.status).toBe(200);
    const saved = await Card.findOne({ displayId: t.card.id });
    expect(response.body).toEqual({
      success: true,
      message: 'OK',
      data: {
        card: {
          ...t.card, title: 'Renamed', description: '<p>Hello</p>', priority: 'urgent', dueDate: '2026-12-31', labels: ['frontend', 'ui'],
          assigneeIds: [String(t.member._id), String(t.viewer._id)], checklist: [{ id: 'k_1', text: 'Step one', done: true }, { id: 'k_2', text: 'Two', done: false }],
          version: 2, updatedAt: saved.updatedAt.toISOString(),
        },
        version: 3,
      },
    });
    expect(Object.keys(response.body.data.card).sort()).toEqual(CARD_KEYS);
    expect(JSON.stringify(response.body)).not.toMatch(PRIVATE);
    expect(saved.version).toBe(2);
  });

  test('changes only the fields sent; clearing a due date and assignees is allowed', async () => {
    const t = await withCard();
    await editCard(t.tokens.owner, t.card.id, { changes: { dueDate: '2026-12-31', labels: ['a'] }, clientMutationId: mid() }).expect(200);
    const { body } = await editCard(t.tokens.owner, t.card.id, { changes: { dueDate: null, assigneeIds: [] }, clientMutationId: mid() }).expect(200);
    expect(body.data.card).toMatchObject({ dueDate: null, assigneeIds: [], labels: ['a'], title: 'Write tests', version: 3 });
    expect(body.data.version).toBe(4);
  });

  test('successive and simultaneous edits each count once (last writer wins)', async () => {
    const t = await withCard();
    const responses = await Promise.all([
      editCard(t.tokens.owner, t.card.id, { changes: { priority: 'high' }, clientMutationId: mid() }),
      editCard(t.tokens.member, t.card.id, { changes: { title: 'By member' }, clientMutationId: mid() }),
      editCard(t.tokens.admin, t.card.id, { changes: { labels: ['x'] }, clientMutationId: mid() }),
    ]);
    expect(responses.every((r) => r.status === 200)).toBe(true);
    const saved = await Card.findOne({ displayId: t.card.id });
    expect(saved).toMatchObject({ priority: 'high', title: 'By member', version: 4 });
    expect(saved.labels).toEqual(['x']);
    expect(await boardVersion(t.board.id)).toBe(5);
  });

  test('refuses an assignee who is not a member of this workspace', async () => {
    const t = await withCard();
    const stranger = await person('Stranger', 6);
    await workspaceOf(stranger, 'other');
    for (const ids of [[String(stranger._id)], [String(t.member._id), String(new mongoose.Types.ObjectId())]]) {
      const response = await editCard(t.tokens.owner, t.card.id, { changes: { assigneeIds: ids }, clientMutationId: mid() });
      expect(response.body).toEqual({ success: false, message: 'The assigneeIds value is not valid.' });
    }
    expect((await Card.findOne({ displayId: t.card.id })).version).toBe(1);
  });

  const invalid = {
    title: ['', '   ', 'a'.repeat(201), 5, null, 'Tab\there'],
    description: [5, null, 'x'.repeat(50_001)],
    priority: ['critical', 'High', null],
    dueDate: ['2026-02-30', '2026-12-1', 'tomorrow', 20261201],
    labels: ['frontend', ['UI'], ['has space'], ['a', 'a'], Array.from({ length: 11 }, (_, i) => `l${i}`), [5]],
    assigneeIds: ['x', ['not-an-id'], [5], ['6b0fdc93cedc0ff72c3f5c8f', '6b0fdc93cedc0ff72c3f5c8f']],
    checklist: [{}, [{ id: 'k', text: 'a' }], [{ id: 'k', text: '', done: true }], [{ id: 'has space', text: 'a', done: true }], [{ id: 'k', text: 'a', done: 'yes' }],
      [{ id: 'k', text: 'a', done: true }, { id: 'k', text: 'b', done: false }], [{ id: 'k', text: 'a', done: true, extra: 1 }], [{ id: 'k', text: 'a'.repeat(201), done: true }], [null]],
  };
  test.each(Object.entries(invalid).flatMap(([key, values]) => values.map((value) => [key, value])))('refuses %s = %j with 400, and changes nothing', async (key, value) => {
    const t = await withCard();
    const response = await editCard(t.tokens.owner, t.card.id, { changes: { [key]: value }, clientMutationId: mid() });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ success: false, message: `The ${key} value is not valid.` });
    expect((await Card.findOne({ displayId: t.card.id })).version).toBe(1);
    expect(await boardVersion(t.board.id)).toBe(2);
  });

  // startDate is editable since the Timeline (tests/api/cardDates.test.js).
  test.each(['dependencyIds', 'listId', 'position', 'version', 'id', 'boardId', 'board', 'createdAt', 'done', 'commentCount', 'displayId'])(
    'refuses a change to %s, which the editor never sends',
    async (key) => {
      const t = await withCard();
      const response = await editCard(t.tokens.owner, t.card.id, { changes: { [key]: null }, clientMutationId: mid() });
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ success: false, message: `The ${key} field can't be changed here.` });
    },
  );

  test.each([
    [{ changes: {} }, 'Nothing to change.'],
    [{ changes: [] }, 'Check the form and try again.'],
    [{ changes: 'title' }, 'Check the form and try again.'],
    [{}, 'Check the form and try again.'],
    [{ changes: { title: 'x' }, listId: 'l' }, 'Unsupported field: listId.'],
    [{ changes: { title: 'x' }, workspaceId: 'w' }, 'Unsupported field: workspaceId.'],
  ])('refuses the body %j', async (body, message) => {
    const t = await withCard();
    const response = await editCard(t.tokens.owner, t.card.id, { clientMutationId: mid(), ...body });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ success: false, message });
  });

  test('requires a clientMutationId', async () => {
    const t = await withCard();
    expect((await editCard(t.tokens.owner, t.card.id, { changes: { title: 'x' } })).body).toEqual({ success: false, message: 'Every change needs a valid clientMutationId.' });
  });
});

describe('PATCH /api/cards/:id: who may edit', () => {
  async function withCard() {
    const t = await team();
    const { body } = await addCard(t.tokens.owner, t.board.id, newCard(t)).expect(201);
    return { ...t, card: body.data.card };
  }
  const change = () => ({ changes: { title: 'Changed' }, clientMutationId: mid() });

  test('refuses a request without a valid access token, and an unverified account', async () => {
    const t = await withCard();
    expect((await editCard(null, t.card.id, change())).status).toBe(401);
    await User.updateOne({ _id: t.member._id }, { verified: false });
    expect((await editCard(t.tokens.member, t.card.id, change())).status).toBe(403);
    expect((await Card.findOne()).title).toBe('Write tests');
  });

  test('refuses a viewer, even one the board is shared with', async () => {
    const t = await withCard();
    await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
    expect((await editCard(t.tokens.viewer, t.card.id, change())).body).toEqual(NO_PERMISSION);
    expect((await Card.findOne()).version).toBe(1);
  });

  test("reports another workspace's card, an unknown card and malformed ids as not found", async () => {
    const t = await withCard();
    const stranger = await person('Stranger', 6);
    const strangerToken = await signIn(stranger);
    await workspaceOf(stranger, 'other');
    expect((await editCard(strangerToken, t.card.id, change())).body).toEqual(CARD_GONE);
    for (const id of ['TND-999', 'TND-0', 'tnd-1', String((await Card.findOne())._id), 'not-an-id', 'TND-1%20']) {
      const response = await editCard(t.tokens.owner, id, change());
      expect(response.status).toBe(404);
      expect(response.body).toEqual(CARD_GONE);
    }
    expect((await Card.findOne()).version).toBe(1);
  });

  test('refuses someone removed from the workspace', async () => {
    const t = await withCard();
    await Membership.deleteOne({ user: t.member._id });
    expect((await editCard(t.tokens.member, t.card.id, change())).body).toEqual({ success: false, message: 'Join a workspace first.' });
  });
});

describe('PATCH /api/cards/:id: repeats and failures', () => {
  async function withCard() {
    const t = await team();
    const { body } = await addCard(t.tokens.owner, t.board.id, newCard(t)).expect(201);
    return { ...t, card: body.data.card };
  }

  test('the same clientMutationId and body again returns the original response and applies once', async () => {
    const t = await withCard();
    const body = { changes: { priority: 'high' }, clientMutationId: mid() };
    const first = await editCard(t.tokens.owner, t.card.id, body).expect(200);
    await editCard(t.tokens.owner, t.card.id, { changes: { title: 'Later' }, clientMutationId: mid() }).expect(200);
    const again = await editCard(t.tokens.owner, t.card.id, body);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body); // the original response, not the card as it is now
    expect((await Card.findOne()).version).toBe(3);
  });

  test('the same id with different changes is refused with 409', async () => {
    const t = await withCard();
    const body = { changes: { priority: 'high' }, clientMutationId: mid() };
    await editCard(t.tokens.owner, t.card.id, body).expect(200);
    expect((await editCard(t.tokens.owner, t.card.id, { ...body, changes: { priority: 'low' } })).body).toEqual(REUSED);
    expect((await Card.findOne()).priority).toBe('high');
  });

  test('concurrent duplicates apply the change once', async () => {
    const t = await withCard();
    const body = { changes: { title: 'Once' }, clientMutationId: mid() };
    const responses = await Promise.all(Array.from({ length: 5 }, () => editCard(t.tokens.owner, t.card.id, body)));
    expect(new Set(responses.map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect((await Card.findOne()).version).toBe(2);
    expect(await boardVersion(t.board.id)).toBe(3);
  });

  test('a failure while raising the board version undoes the change, and the id works afterwards', async () => {
    const t = await withCard();
    const body = { changes: { title: 'Undone', labels: ['x'] }, clientMutationId: mid() };
    jest.spyOn(Board, 'findOneAndUpdate').mockRejectedValueOnce(new Error('connection reset'));
    expect((await editCard(t.tokens.owner, t.card.id, body)).body).toEqual(HIDDEN);
    const saved = await Card.findOne();
    expect(saved).toMatchObject({ title: 'Write tests', version: 1 });
    expect(saved.labels).toEqual([]);
    expect(await boardVersion(t.board.id)).toBe(2);
    await editCard(t.tokens.owner, t.card.id, body).expect(200);
  });

  test('a failure after the board version was raised undoes the edit and keeps the version', async () => {
    const t = await withCard();
    jest.spyOn(MutationRecord, 'updateOne').mockResolvedValueOnce({ modifiedCount: 0 });
    expect((await editCard(t.tokens.owner, t.card.id, { changes: { priority: 'low' }, clientMutationId: mid() })).body).toEqual(HIDDEN);
    expect((await Card.findOne()).priority).toBe('medium');
    expect(await boardVersion(t.board.id)).toBe(3); // raised, never lowered
  });

  test('the undo never overwrites a later edit by someone else', async () => {
    const t = await withCard();
    const original = Board.findOneAndUpdate.bind(Board);
    jest.spyOn(Board, 'findOneAndUpdate').mockImplementationOnce(async () => {
      // Someone else edits the card in between, then this request fails.
      await Card.updateOne({ displayId: t.card.id }, { $set: { title: 'Theirs' }, $inc: { version: 1 } });
      throw new Error('connection reset');
    });
    expect((await editCard(t.tokens.owner, t.card.id, { changes: { title: 'Mine' }, clientMutationId: mid() })).body).toEqual(HIDDEN);
    expect(await Card.findOne()).toMatchObject({ title: 'Theirs', version: 3 });
    expect(original).toBeDefined();
  });

  test('a card removed while it was being edited gives 404', async () => {
    const t = await withCard();
    jest.spyOn(Card, 'findOneAndUpdate').mockResolvedValueOnce(null);
    expect((await editCard(t.tokens.owner, t.card.id, { changes: { title: 'x' }, clientMutationId: mid() })).body).toEqual(CARD_GONE);
  });

  test('a card in a "done" list reports its dependencies and comments', async () => {
    const t = await withCard();
    const dep = await Card.create({ board: t.board.id, list: t.lists.Done, position: 5, title: 'Dep' });
    await Card.updateOne({ displayId: t.card.id }, { list: t.lists.Done, dependencies: [dep._id] });
    const { body } = await editCard(t.tokens.owner, t.card.id, { changes: { priority: 'low' }, clientMutationId: mid() }).expect(200);
    expect(body.data.card).toMatchObject({ done: true, dependencyIds: [dep.displayId], listId: t.lists.Done });
  });
});
