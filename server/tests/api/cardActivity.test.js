import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { ActivityLog, Board, Card, Membership, Notification, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { CARD_ACTIVITY_LIMIT } from '../../src/services/boardService.js';
import { invalidPaths, useTestDatabase } from '../setup/database.js';

// GET /api/cards/:id/activity (the card pane's history) and display ids kept on entries.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(20_000);

const CARD_GONE = { success: false, message: 'This card does not exist or was removed.' };
const NO_PERMISSION = { success: false, message: "You don't have permission to do that." };
let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => { await Promise.all(rateLimitStores.map((store) => store.resetAll())); });

const person = (first, n) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`, passwordHash, color: `var(--user-${n})`, verified: true,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const auth = (call, token) => (token ? call.set('Authorization', `Bearer ${token}`) : call);
const api = {
  board: (token, body) => auth(request(app).post('/api/boards'), token).send(body),
  open: (token, id) => auth(request(app).get(`/api/boards/${id}`), token),
  add: (token, boardId, listId, title) => auth(request(app).post(`/api/boards/${boardId}/cards`), token).send({ listId, title, position: 1, clientMutationId: mid() }),
  edit: (token, id, changes) => auth(request(app).patch(`/api/cards/${id}`), token).send({ changes, clientMutationId: mid() }),
  move: (token, id, listId) => auth(request(app).patch(`/api/cards/${id}/move`), token).send({ listId, position: 1, clientMutationId: mid() }),
  remove: (token, id) => auth(request(app).delete(`/api/cards/${id}`), token).send({ clientMutationId: mid() }),
  history: (token, id) => auth(request(app).get(`/api/cards/${id}/activity`), token),
  feed: (token) => auth(request(app).get('/api/activity'), token),
};

async function team() {
  const [owner, member, viewer] = await Promise.all([person('Tirth', 1), person('Mimansa', 3), person('Priyanka', 4)]);
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [member, 'member'], [viewer, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const tokens = { owner: await signIn(owner), member: await signIn(member), viewer: await signIn(viewer) };
  const board = (await api.board(tokens.owner, { name: 'Sprint', template: 'sprint' }).expect(201)).body.data;
  const lists = Object.fromEntries((await api.open(tokens.owner, board.id)).body.data.lists.map((l) => [l.name, l.id]));
  const card = (await api.add(tokens.owner, board.id, lists['To do'], 'Card').expect(201)).body.data.card;
  return { owner, member, viewer, workspace, tokens, board, lists, card };
}
const id = (user) => String(user._id);

describe('GET /api/cards/:id/activity', () => {
  test("returns the card's history newest first, in the mock's shape: creation, edits and moves", async () => {
    const t = await team();
    await api.edit(t.tokens.member, t.card.id, { priority: 'high' }).expect(200);
    await api.move(t.tokens.member, t.card.id, t.lists.Done).expect(200);
    const other = (await api.add(t.tokens.owner, t.board.id, t.lists['To do'], 'Other').expect(201)).body.data.card;
    const response = await api.history(t.tokens.owner, t.card.id);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      message: 'OK',
      data: [
        { id: expect.any(String), userId: id(t.member), boardId: t.board.id, cardId: t.card.id, text: `moved ${t.card.id} from To do to Done`, createdAt: expect.any(String) },
        { id: expect.any(String), userId: id(t.member), boardId: t.board.id, cardId: t.card.id, text: 'changed priority to high', createdAt: expect.any(String) },
        { id: expect.any(String), userId: id(t.owner), boardId: t.board.id, cardId: t.card.id, text: `created ${t.card.id}`, createdAt: expect.any(String) },
      ],
    });
    expect((await api.history(t.tokens.owner, other.id)).body.data.map((a) => a.text)).toEqual([`created ${other.id}`]);
  });

  test('a multi-field edit is listed last field first, as the mock lists it', async () => {
    const t = await team();
    await api.edit(t.tokens.owner, t.card.id, { title: 'Renamed', dueDate: '2026-12-05' }).expect(200);
    expect((await api.history(t.tokens.owner, t.card.id)).body.data.map((a) => a.text)).toEqual(['changed due date none → Dec 5', 'changed the title', `created ${t.card.id}`]);
  });

  test(`returns at most the latest ${CARD_ACTIVITY_LIMIT}, as the mock does, with no paging`, async () => {
    const t = await team();
    for (let i = 0; i < CARD_ACTIVITY_LIMIT + 2; i += 1) await api.edit(t.tokens.owner, t.card.id, { priority: i % 2 ? 'low' : 'high' }).expect(200);
    const { body } = await api.history(t.tokens.owner, t.card.id);
    expect(body.data).toHaveLength(CARD_ACTIVITY_LIMIT);
    expect(body.data.at(-1).text).not.toBe(`created ${t.card.id}`);
    expect(CARD_ACTIVITY_LIMIT).toBe(20);
  });

  test('includes entries written before display ids were stored', async () => {
    const t = await team();
    const saved = await Card.findOne({ displayId: t.card.id });
    await ActivityLog.collection.insertOne({ actor: t.owner._id, board: saved.board, card: saved._id, text: 'an older entry', createdAt: new Date(Date.now() + 1000) });
    const { body } = await api.history(t.tokens.owner, t.card.id);
    expect(body.data[0]).toMatchObject({ text: 'an older entry', cardId: t.card.id });
  });

  test('a deleted card has no history here (404), as in the mock; its entries stay in the workspace feed', async () => {
    const t = await team();
    await api.edit(t.tokens.owner, t.card.id, { title: 'Renamed' }).expect(200);
    await api.remove(t.tokens.member, t.card.id).expect(200);
    const response = await api.history(t.tokens.owner, t.card.id);
    expect(response.status).toBe(404);
    expect(response.body).toEqual(CARD_GONE);
    const { body } = await api.feed(t.tokens.owner);
    expect(body.data.map((a) => [a.text, a.cardId])).toEqual([
      [`deleted ${t.card.id}`, t.card.id], ['changed the title', t.card.id], [`created ${t.card.id}`, t.card.id],
    ]);
  });

  test('editors and owners read it; a Viewer only on a board shared with them', async () => {
    const t = await team();
    await api.history(t.tokens.member, t.card.id).expect(200);
    const refused = await api.history(t.tokens.viewer, t.card.id);
    expect(refused.status).toBe(403);
    expect(refused.body).toEqual(NO_PERMISSION);
    await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
    expect((await api.history(t.tokens.viewer, t.card.id).expect(200)).body.data.map((a) => a.text)).toEqual([`created ${t.card.id}`]);
  });

  test("never shows another workspace's card: it is not found", async () => {
    const t = await team();
    const stranger = await person('Stranger', 6);
    const theirs = await Workspace.create({ name: 'Other', slug: 'other', badge: 'O', owner: stranger._id });
    await Membership.create({ user: stranger._id, workspace: theirs._id, role: 'owner' });
    await User.updateOne({ _id: stranger._id }, { activeWorkspace: theirs._id });
    const response = await api.history(await signIn(stranger), t.card.id);
    expect(response.status).toBe(404);
    expect(response.body).toEqual(CARD_GONE);
  });

  test('unknown and malformed card ids are not found', async () => {
    const t = await team();
    for (const cardId of ['TND-999', 'TND-0', 'tnd-1', 'not-an-id', String(new mongoose.Types.ObjectId()), '%7B%22%24ne%22%3Anull%7D']) {
      const response = await api.history(t.tokens.owner, cardId);
      expect(response.status).toBe(404);
      expect(response.body).toEqual(CARD_GONE);
    }
  });

  test('refuses a request without a session, or from someone without a workspace', async () => {
    const t = await team();
    for (const token of [null, 'not.a.jwt']) expect((await api.history(token, t.card.id)).status).toBe(401);
    await Membership.deleteOne({ user: t.member._id });
    expect((await api.history(t.tokens.member, t.card.id)).body).toEqual({ success: false, message: 'Join a workspace first.' });
  });
});

describe('display ids kept on activity entries', () => {
  test('every card entry stores the display id, and it survives the delete', async () => {
    const t = await team();
    await api.edit(t.tokens.owner, t.card.id, { labels: ['ui'] }).expect(200);
    await api.move(t.tokens.owner, t.card.id, t.lists.Review).expect(200);
    await api.remove(t.tokens.owner, t.card.id).expect(200);
    expect(await Card.countDocuments({ displayId: t.card.id })).toBe(0);
    const entries = await ActivityLog.find().sort({ createdAt: 1, _id: 1 });
    expect(entries.map((e) => [e.text, e.cardDisplayId])).toEqual([
      [`created ${t.card.id}`, t.card.id], ['changed the labels', t.card.id], [`moved ${t.card.id} from To do to Review`, t.card.id], [`deleted ${t.card.id}`, t.card.id],
    ]);
  });

  test('the field is optional (older entries have none) and must look like a display id when present', async () => {
    const base = { actor: new mongoose.Types.ObjectId(), board: new mongoose.Types.ObjectId(), text: 'x' };
    expect(await invalidPaths(new ActivityLog(base))).toEqual({});
    expect(await invalidPaths(new ActivityLog({ ...base, cardDisplayId: 'TND-12' }))).toEqual({});
    expect(await invalidPaths(new ActivityLog({ ...base, cardDisplayId: 'card 12' }))).toEqual({ cardDisplayId: 'regexp' });
    expect(new ActivityLog(base).cardDisplayId).toBeNull();
  });

  test('assignment notifications are unchanged and still name the card', async () => {
    const t = await team();
    await api.edit(t.tokens.owner, t.card.id, { assigneeIds: [id(t.owner), id(t.member)] }).expect(200);
    const notes = await Notification.find();
    expect(notes.map((n) => [n.type, String(n.recipient), n.text])).toEqual([['assignment', id(t.member), 'assigned you']]);
    const { body } = await auth(request(app).get('/api/notifications'), t.tokens.member);
    expect(body.data[0].cardId).toBe(t.card.id);
  });
});
