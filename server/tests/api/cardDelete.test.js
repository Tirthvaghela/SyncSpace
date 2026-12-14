import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, Comment, Counter, Membership, MutationRecord, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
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
const HIDDEN = { success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) };
const REUSED = { success: false, message: 'This clientMutationId was already used for a different request.' };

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
  remove: (token, id, body) => auth(request(app).delete(`/api/cards/${id}`), token).send(body),
};

// A Sprint board made through the API, with cards A, B and C in "To do"; A has two comments.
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
  const a = await Card.findOne({ displayId: cards.A.id });
  await Comment.create({ clientId: 'c_1', card: a._id, author: owner._id, text: 'One' });
  await Comment.create({ clientId: 'c_2', card: a._id, author: member._id, text: 'Two' });
  const b = await Card.findOne({ displayId: cards.B.id });
  await Comment.create({ clientId: 'c_3', card: b._id, author: owner._id, text: 'On B' });
  return { owner, admin, member, viewer, workspace, tokens, board, lists, cards };
}
const del = () => ({ clientMutationId: mid() });
const boardVersion = async (id) => (await Board.findById(id)).version;
const titles = async () => (await Card.find().sort({ position: 1 })).map((c) => c.title);

describe('DELETE /api/cards/:id: deleting', () => {
  test('deletes the card and its comments, raises the board version by one and answers { version }', async () => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    const response = await api.remove(t.tokens.member, t.cards.A.id, del());
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, message: 'OK', data: { version: before + 1 } });
    expect(await boardVersion(t.board.id)).toBe(before + 1);
    expect(await titles()).toEqual(['B', 'C']);
    expect((await Comment.find()).map((c) => c.text)).toEqual(['On B']);
    const { body } = await api.open(t.tokens.owner, t.board.id);
    expect(body.data.cards.map((c) => c.title)).toEqual(['B', 'C']);
  });

  test('leaves counters, other cards and their versions alone; a dependency on it disappears from views', async () => {
    const t = await team();
    const a = await Card.findOne({ displayId: t.cards.A.id });
    await Card.updateOne({ displayId: t.cards.B.id }, { dependencies: [a._id] });
    const counters = await Counter.find().sort({ _id: 1 }).lean();
    await api.remove(t.tokens.owner, t.cards.A.id, del()).expect(200);
    expect(await Counter.find().sort({ _id: 1 }).lean()).toEqual(counters);
    expect((await Card.findOne({ displayId: t.cards.C.id })).version).toBe(1);
    const { body } = await api.open(t.tokens.owner, t.board.id);
    expect(body.data.cards.find((c) => c.title === 'B').dependencyIds).toEqual([]);
    // Display ids are never reused: the next card gets a new one.
    const next = await api.add(t.tokens.owner, t.board.id, { listId: t.lists['To do'], title: 'D', position: 1, clientMutationId: mid() }).expect(201);
    expect(next.body.data.card.id).toBe('TND-4');
  });

  test('owners, admins and members may delete; each delete raises the version once', async () => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    for (const [who, title] of [['owner', 'A'], ['admin', 'B'], ['member', 'C']]) await api.remove(t.tokens[who], t.cards[title].id, del()).expect(200);
    expect(await Card.countDocuments()).toBe(0);
    expect(await boardVersion(t.board.id)).toBe(before + 3);
  });
});

describe('DELETE /api/cards/:id: missing cards and access', () => {
  test('an already deleted card, with a new mutation id, gives 404', async () => {
    const t = await team();
    await api.remove(t.tokens.owner, t.cards.A.id, del()).expect(200);
    const before = await boardVersion(t.board.id);
    const response = await api.remove(t.tokens.owner, t.cards.A.id, del());
    expect(response.status).toBe(404);
    expect(response.body).toEqual(CARD_GONE);
    expect(await boardVersion(t.board.id)).toBe(before);
  });

  test('unknown and malformed card ids give 404', async () => {
    const t = await team();
    for (const id of ['TND-999', 'TND-0', 'tnd-1', String((await Card.findOne())._id), 'not-an-id']) {
      const response = await api.remove(t.tokens.owner, id, del());
      expect(response.status).toBe(404);
      expect(response.body).toEqual(CARD_GONE);
    }
    expect(await Card.countDocuments()).toBe(3);
  });

  test("another workspace's card gives the same 404, and stays", async () => {
    const t = await team();
    const stranger = await person('Stranger', 6);
    const strangerToken = await signIn(stranger);
    await workspaceOf(stranger, 'other');
    expect((await api.remove(strangerToken, t.cards.A.id, del())).body).toEqual(CARD_GONE);
    expect(await titles()).toEqual(['A', 'B', 'C']);
  });

  test('refuses a viewer, even one the board is shared with', async () => {
    const t = await team();
    expect((await api.remove(t.tokens.viewer, t.cards.A.id, del())).body).toEqual(NO_PERMISSION);
    await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
    const response = await api.remove(t.tokens.viewer, t.cards.A.id, del());
    expect(response.status).toBe(403);
    expect(response.body).toEqual(NO_PERMISSION);
    expect(await Card.countDocuments()).toBe(3);
  });

  test('refuses an unverified account, a request without a session, and someone removed from the workspace', async () => {
    const t = await team();
    expect((await api.remove(null, t.cards.A.id, del())).status).toBe(401);
    expect((await api.remove('not.a.jwt', t.cards.A.id, del())).status).toBe(401);
    await User.updateOne({ _id: t.admin._id }, { verified: false });
    const unverified = await api.remove(t.tokens.admin, t.cards.A.id, del());
    expect(unverified.status).toBe(403);
    expect(unverified.body.data).toEqual({ unverified: true });
    await Membership.deleteOne({ user: t.member._id });
    expect((await api.remove(t.tokens.member, t.cards.A.id, del())).body).toEqual({ success: false, message: 'Join a workspace first.' });
    expect(await Card.countDocuments()).toBe(3);
  });

  test.each([
    [{}, 'Every change needs a valid clientMutationId.'],
    [undefined, 'Every change needs a valid clientMutationId.'],
    [{ clientMutationId: 'has space' }, 'Every change needs a valid clientMutationId.'],
    [{ clientMutationId: 5 }, 'Every change needs a valid clientMutationId.'],
    [{ clientMutationId: 'm_x', boardId: 'b' }, 'Unsupported field: boardId.'],
    [{ clientMutationId: 'm_x', force: true }, 'Unsupported field: force.'],
    [[1], 'Check the form and try again.'],
  ])('refuses the body %j with 400, and deletes nothing', async (body, message) => {
    const t = await team();
    const response = await api.remove(t.tokens.owner, t.cards.A.id, body);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ success: false, message });
    expect(await Card.countDocuments()).toBe(3);
  });
});

describe('DELETE /api/cards/:id: repeats and concurrency', () => {
  test('a repeat after the card is gone gets the original response, not 404', async () => {
    const t = await team();
    const body = del();
    const first = await api.remove(t.tokens.owner, t.cards.A.id, body).expect(200);
    await api.edit(t.tokens.owner, t.cards.B.id, { changes: { title: 'B2' }, clientMutationId: mid() }).expect(200); // board moves on
    const again = await api.remove(t.tokens.owner, t.cards.A.id, body);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(await boardVersion(t.board.id)).toBe(first.body.data.version + 1);
  });

  test('the same id on another card or another route is refused with 409', async () => {
    const t = await team();
    const body = del();
    await api.remove(t.tokens.owner, t.cards.A.id, body).expect(200);
    expect((await api.remove(t.tokens.owner, t.cards.B.id, body)).body).toEqual(REUSED);
    expect((await api.edit(t.tokens.owner, t.cards.C.id, { changes: { title: 'x' }, ...body })).body).toEqual(REUSED);
    // A delete reusing an edit's id is refused too, whether or not the card still exists.
    const edit = { changes: { title: 'x' }, clientMutationId: mid() };
    await api.edit(t.tokens.owner, t.cards.C.id, edit).expect(200);
    expect((await api.remove(t.tokens.owner, t.cards.C.id, { clientMutationId: edit.clientMutationId })).body).toEqual(REUSED);
    expect(await titles()).toEqual(['B', 'x']);
  });

  test('reusing an id on a card that is gone is still refused with 409, never answered with another result', async () => {
    const t = await team();
    const body = del();
    await api.remove(t.tokens.owner, t.cards.A.id, body).expect(200);
    // The same id on an unknown card, and on another deleted card.
    expect((await api.remove(t.tokens.owner, 'TND-999', body)).body).toEqual(REUSED);
    await api.remove(t.tokens.owner, t.cards.B.id, del()).expect(200);
    expect((await api.remove(t.tokens.owner, t.cards.B.id, body)).body).toEqual(REUSED);
    // An edit's id, used later to delete that card once it is gone.
    const edit = { changes: { title: 'x' }, clientMutationId: mid() };
    await api.edit(t.tokens.owner, t.cards.C.id, edit).expect(200);
    await api.remove(t.tokens.owner, t.cards.C.id, del()).expect(200);
    expect((await api.remove(t.tokens.owner, t.cards.C.id, { clientMutationId: edit.clientMutationId })).body).toEqual(REUSED);
  });

  test('a repeat of a deleted card is answered only while the person may still delete there', async () => {
    const t = await team();
    const body = del();
    await api.remove(t.tokens.member, t.cards.A.id, body).expect(200);
    await Membership.updateOne({ user: t.member._id }, { role: 'viewer' });
    expect((await api.remove(t.tokens.member, t.cards.A.id, body)).body).toEqual(NO_PERMISSION);
    // Someone else's id is not theirs to repeat: another person gets 404.
    expect((await api.remove(t.tokens.admin, t.cards.A.id, body)).body).toEqual(CARD_GONE);
  });

  test('concurrent copies of one delete apply it once, and all get the same response', async () => {
    const t = await team();
    const body = del();
    const before = await boardVersion(t.board.id);
    const responses = await Promise.all(Array.from({ length: 5 }, () => api.remove(t.tokens.owner, t.cards.A.id, body)));
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(new Set(responses.map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect(await boardVersion(t.board.id)).toBe(before + 1);
    expect(await titles()).toEqual(['B', 'C']);
  });

  test('two people deleting the same card at once: one succeeds, the other gets 404', async () => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    const responses = await Promise.all([api.remove(t.tokens.owner, t.cards.A.id, del()), api.remove(t.tokens.admin, t.cards.A.id, del())]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 404]);
    // The loser may have raised the version before finding the card gone; it is never lowered.
    expect([before + 1, before + 2]).toContain(await boardVersion(t.board.id));
    expect(await MutationRecord.countDocuments({ body: null })).toBe(0);
  });

  test('a repeat that arrives while the delete is still running waits for it', async () => {
    const t = await team();
    const body = del();
    await api.remove(t.tokens.owner, t.cards.A.id, body).expect(200);
    await MutationRecord.updateMany({ clientMutationId: body.clientMutationId }, { body: null }); // as if still running
    const started = Date.now();
    const response = await api.remove(t.tokens.owner, t.cards.A.id, body);
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ success: false, message: 'This change is still being saved. Try again in a moment.' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(4800);
  });

  test('deleting, editing and moving other cards at once all apply', async () => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    const responses = await Promise.all([
      api.remove(t.tokens.owner, t.cards.A.id, del()),
      api.edit(t.tokens.admin, t.cards.B.id, { changes: { title: 'B2' }, clientMutationId: mid() }),
      api.move(t.tokens.member, t.cards.C.id, { listId: t.lists.Done, position: 1, clientMutationId: mid() }),
    ]);
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await boardVersion(t.board.id)).toBe(before + 3);
    expect(await titles()).toEqual(['C', 'B2']);
  });
});

describe('DELETE /api/cards/:id: failures put everything back (no transactions)', () => {
  test('a failure after the card and comments were removed restores them exactly, and frees the id', async () => {
    const t = await team();
    const body = del();
    const card = await Card.findOne({ displayId: t.cards.A.id }).lean();
    const comments = await Comment.find({ card: card._id }).sort({ _id: 1 }).lean();
    const before = await boardVersion(t.board.id);
    jest.spyOn(MutationRecord, 'updateOne').mockResolvedValueOnce({ modifiedCount: 0 });
    const response = await api.remove(t.tokens.owner, t.cards.A.id, body);
    expect(response.status).toBe(500);
    expect(response.body).toEqual(HIDDEN);
    expect(await Card.findById(card._id).lean()).toEqual(card);
    expect(await Comment.find({ card: card._id }).sort({ _id: 1 }).lean()).toEqual(comments);
    expect(await boardVersion(t.board.id)).toBe(before + 1); // raised, never lowered
    expect(await MutationRecord.countDocuments({ clientMutationId: body.clientMutationId })).toBe(0);
    await api.remove(t.tokens.owner, t.cards.A.id, body).expect(200);
  });

  test('a failure while removing the comments restores the card', async () => {
    const t = await team();
    jest.spyOn(Comment, 'deleteMany').mockRejectedValueOnce(new Error('disk full at 10.0.0.5'));
    expect((await api.remove(t.tokens.owner, t.cards.A.id, del())).body).toEqual(HIDDEN);
    expect(await titles()).toEqual(['A', 'B', 'C']);
    expect(await Comment.countDocuments()).toBe(3);
  });

  test('a failure before anything was removed keeps the card, and the version it raised', async () => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    jest.spyOn(Card, 'findOneAndDelete').mockImplementationOnce(() => { throw new Error('connection reset'); });
    expect((await api.remove(t.tokens.owner, t.cards.A.id, del())).body).toEqual(HIDDEN);
    expect(await boardVersion(t.board.id)).toBe(before + 1); // raised, never lowered
    expect(await Card.countDocuments()).toBe(3);
  });

  test('a card deleted by someone else in between gives 404 and keeps the version it raised', async () => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    const original = Card.findOneAndDelete.bind(Card);
    jest.spyOn(Card, 'findOneAndDelete').mockImplementationOnce((...args) => {
      const query = original(...args);
      return { lean: async () => { await Card.deleteOne({ displayId: t.cards.A.id }); return null; }, query };
    });
    expect((await api.remove(t.tokens.owner, t.cards.A.id, del())).body).toEqual(CARD_GONE);
    expect(await boardVersion(t.board.id)).toBe(before + 1); // raised, never lowered
  });

  test('putting back never overwrites: a document that exists again is left as it is', async () => {
    const t = await team();
    const a = await Card.findOne({ displayId: t.cards.A.id }).lean();
    jest.spyOn(MutationRecord, 'updateOne').mockImplementationOnce(async () => {
      // Someone restores a card with the same _id and different content in between.
      await Card.collection.insertOne({ ...a, title: 'Theirs', version: 9 });
      await Comment.collection.insertOne({ _id: (await Comment.findOne({ clientId: 'c_9' }))?._id ?? new mongoose.Types.ObjectId(), clientId: 'c_9', card: a._id, author: t.owner._id, text: 'New', reply: false, editedAt: null });
      return { modifiedCount: 0 };
    });
    expect((await api.remove(t.tokens.owner, t.cards.A.id, del())).body).toEqual(HIDDEN);
    expect(await Card.findById(a._id)).toMatchObject({ title: 'Theirs', version: 9 });
    expect((await Comment.find({ card: a._id })).map((c) => c.text).sort()).toEqual(['New', 'One', 'Two']);
  });

  test('if the undo itself fails, the original error is still hidden and the failure is logged', async () => {
    const t = await team();
    jest.spyOn(MutationRecord, 'updateOne').mockResolvedValueOnce({ modifiedCount: 0 });
    jest.spyOn(Card.collection, 'insertMany').mockRejectedValueOnce(new Error('second failure'));
    expect((await api.remove(t.tokens.owner, t.cards.A.id, del())).body).toEqual(HIDDEN);
    expect(errors.mock.calls.map((a) => String(a[0]?.message ?? a[0]))).toContain('Could not undo a failed card write: second failure');
  });
});

describe('card creation, editing and moving still work alongside deletes', () => {
  test('add, edit and move after a delete', async () => {
    const t = await team();
    await api.remove(t.tokens.owner, t.cards.C.id, del()).expect(200);
    const added = await api.add(t.tokens.owner, t.board.id, { listId: t.lists['To do'], title: 'D', position: 1, clientMutationId: mid() }).expect(201);
    expect(added.body.data.card).toMatchObject({ id: 'TND-4', position: 4 });
    await api.edit(t.tokens.owner, 'TND-4', { changes: { priority: 'high' }, clientMutationId: mid() }).expect(200);
    await api.move(t.tokens.owner, t.cards.A.id, { listId: t.lists.Done, position: 1, clientMutationId: mid() }).expect(200);
    expect(await titles()).toEqual(['A', 'B', 'D']);
    expect((await Card.findOne({ displayId: 'TND-4' })).priority).toBe('high');
  });

  test('editing or moving a deleted card gives 404', async () => {
    const t = await team();
    await api.remove(t.tokens.owner, t.cards.A.id, del()).expect(200);
    expect((await api.edit(t.tokens.owner, t.cards.A.id, { changes: { title: 'x' }, clientMutationId: mid() })).body).toEqual(CARD_GONE);
    expect((await api.move(t.tokens.owner, t.cards.A.id, { listId: t.lists.Done, position: 1, clientMutationId: mid() })).body).toEqual(CARD_GONE);
  });
});
