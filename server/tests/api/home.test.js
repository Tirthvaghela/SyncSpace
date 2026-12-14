import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { ActivityLog, Board, Card, Comment, List, Membership, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';

// GET /api/cards/mine and GET /api/activity: what Home loads, read-only.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
// Each test signs in several people and builds boards through the API.
jest.setTimeout(20_000);

const NO_WORKSPACE = { success: false, message: 'Join a workspace first.' };
const CARD_KEYS = ['assigneeIds', 'boardId', 'checklist', 'commentCount', 'completedAt', 'createdAt', 'dependencyIds', 'description', 'done', 'doneListId', 'dueDate', 'id', 'labels', 'listId', 'position', 'priority', 'startDate', 'title', 'updatedAt', 'version'];
let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => { await Promise.all(rateLimitStores.map((store) => store.resetAll())); });

const person = (first, n) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`, passwordHash, color: `var(--user-${n})`, verified: true,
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
const get = (token, path) => auth(request(app).get(`/api/${path}`), token);
const post = (token, path, body) => auth(request(app).post(`/api/${path}`), token).send(body);

async function team() {
  const [owner, member, viewer] = await Promise.all([person('Tirth', 1), person('Mimansa', 3), person('Priyanka', 4)]);
  const workspace = await workspaceOf(owner, 'team-3', [[member, 'member'], [viewer, 'viewer']]);
  const tokens = { owner: await signIn(owner), member: await signIn(member), viewer: await signIn(viewer) };
  const board = async (name, template) => {
    const b = (await post(tokens.owner, 'boards', { name, template }).expect(201)).body.data;
    const lists = Object.fromEntries((await get(tokens.owner, `boards/${b.id}`)).body.data.lists.map((l) => [l.name, l.id]));
    return { ...b, lists };
  };
  const sprint = await board('Sprint', 'sprint');
  const blank = await board('Blank', 'blank');
  // Cards are assigned to whoever adds them.
  const add = async (token, b, listName, title) => (await post(token, `boards/${b.id}/cards`, { listId: b.lists[listName], title, position: 1, clientMutationId: mid() }).expect(201)).body.data.card;
  return { owner, member, viewer, workspace, tokens, sprint, blank, add };
}

describe('GET /api/cards/mine', () => {
  test("returns this person's cards on boards they can open, in the board's card shape plus doneListId", async () => {
    const t = await team();
    const mine = await t.add(t.tokens.member, t.sprint, 'To do', 'Mine');
    await t.add(t.tokens.owner, t.sprint, 'To do', "Owner's");
    const onBlank = await t.add(t.tokens.member, t.blank, 'List 1', 'Mine on blank');
    const response = await get(t.tokens.member, 'cards/mine').expect(200);
    expect(response.body).toEqual({
      success: true,
      message: 'OK',
      data: { items: [{ ...mine, doneListId: t.sprint.lists.Done }, { ...onBlank, doneListId: null }], next: null },
    });
    for (const card of response.body.data.items) expect(Object.keys(card).sort()).toEqual(CARD_KEYS);
    expect(JSON.stringify(response.body)).not.toMatch(/_id|__v|passwordHash|"assignees"|"dependencies"/);
  });

  test('includes cards assigned by an edit, reports comments, done and dependencies, and skips an archived done list', async () => {
    const t = await team();
    const a = await t.add(t.tokens.owner, t.sprint, 'Done', 'Shipped');
    const b = await t.add(t.tokens.owner, t.sprint, 'To do', 'Next');
    await request(app).patch(`/api/cards/${a.id}`).set('Authorization', `Bearer ${t.tokens.owner}`).send({ changes: { assigneeIds: [String(t.member._id)] }, clientMutationId: mid() }).expect(200);
    const saved = await Card.findOne({ displayId: a.id });
    await Card.updateOne({ displayId: b.id }, { assignees: [t.member._id], dependencies: [saved._id] });
    await Comment.create({ clientId: 'c_1', card: saved._id, author: t.owner._id, text: 'Nice' });
    await List.updateOne({ _id: t.sprint.lists.Done }, { archived: true });
    const extraDone = await List.create({ board: t.sprint.id, name: 'Released', position: 6, stage: 'done' });
    const { body } = await get(t.tokens.member, 'cards/mine').expect(200);
    expect(body.data.items.map((c) => [c.title, c.done, c.commentCount, c.dependencyIds, c.doneListId])).toEqual([
      ['Shipped', true, 1, [], String(extraDone._id)],
      ['Next', false, 0, [a.id], String(extraDone._id)],
    ]);
  });

  test('a viewer only sees cards on boards shared with them', async () => {
    const t = await team();
    const card = await t.add(t.tokens.owner, t.sprint, 'To do', 'For viewer');
    await Card.updateOne({ displayId: card.id }, { assignees: [t.viewer._id] });
    expect((await get(t.tokens.viewer, 'cards/mine')).body.data).toEqual({ items: [], next: null });
    await Board.updateOne({ _id: t.sprint.id }, { viewers: [t.viewer._id] });
    expect((await get(t.tokens.viewer, 'cards/mine')).body.data.items.map((c) => c.title)).toEqual(['For viewer']);
  });

  test("never includes another workspace's cards, or a card whose list is gone", async () => {
    const t = await team();
    const stranger = await person('Stranger', 6);
    const other = await workspaceOf(stranger, 'other');
    const theirs = await Board.create({ workspace: other._id, name: 'Theirs' });
    const theirList = await List.create({ board: theirs._id, name: 'L', position: 1 });
    await Card.create({ board: theirs._id, list: theirList._id, position: 1, title: 'Theirs', assignees: [t.member._id] });
    await Card.create({ board: t.sprint.id, list: new mongoose.Types.ObjectId(), position: 1, title: 'Orphan', assignees: [t.member._id] });
    expect((await get(t.tokens.member, 'cards/mine')).body.data).toEqual({ items: [], next: null });
  });

  test('refuses a request without a session or a workspace', async () => {
    await team();
    expect((await get(null, 'cards/mine')).status).toBe(401);
    expect((await get(await signIn(await person('Lone', 5)), 'cards/mine')).body).toEqual(NO_WORKSPACE);
  });
});

describe('GET /api/activity', () => {
  test('is empty for a workspace where nothing has happened', async () => {
    const t = await team();
    expect((await get(t.tokens.owner, 'activity').expect(200)).body).toEqual({ success: true, message: 'OK', data: [] });
  });

  test('shows what card changes logged', async () => {
    const t = await team();
    const card = await t.add(t.tokens.owner, t.sprint, 'To do', 'Card');
    const { body } = await get(t.tokens.member, 'activity').expect(200);
    expect(body.data).toEqual([{ id: expect.any(String), userId: String(t.owner._id), boardId: t.sprint.id, cardId: card.id, text: `created ${card.id}`, createdAt: expect.any(String) }]);
  });

  test('returns up to 12 entries, newest first, in the mock shape', async () => {
    const t = await team();
    const card = await t.add(t.tokens.owner, t.sprint, 'To do', 'Card');
    const saved = await Card.findOne({ displayId: card.id });
    await ActivityLog.deleteMany({}); // only the entries below
    const base = Date.now();
    for (let i = 0; i < 14; i += 1) {
      await ActivityLog.create({ actor: t.owner._id, board: t.sprint.id, card: i % 2 ? saved._id : null, text: `entry ${i}`, createdAt: new Date(base - (14 - i) * 1000) });
    }
    const { body } = await get(t.tokens.member, 'activity').expect(200);
    expect(body.data).toHaveLength(12);
    expect(body.data.map((e) => e.text)).toEqual(Array.from({ length: 12 }, (_, i) => `entry ${13 - i}`));
    expect(body.data[0]).toEqual({ id: expect.any(String), userId: String(t.owner._id), boardId: t.sprint.id, cardId: card.id, text: 'entry 13', createdAt: expect.any(String) });
    expect(body.data[1].cardId).toBeNull();
  });

  test("a viewer sees only shared boards' activity; nobody sees another workspace's", async () => {
    const t = await team();
    await ActivityLog.create({ actor: t.owner._id, board: t.sprint.id, text: 'on sprint' });
    await ActivityLog.create({ actor: t.owner._id, board: t.blank.id, text: 'on blank' });
    await Board.updateOne({ _id: t.blank.id }, { viewers: [t.viewer._id] });
    const stranger = await person('Stranger', 6);
    const theirs = await Board.create({ workspace: (await workspaceOf(stranger, 'other'))._id, name: 'Theirs' });
    await ActivityLog.create({ actor: stranger._id, board: theirs._id, text: 'theirs' });
    expect((await get(t.tokens.viewer, 'activity')).body.data.map((e) => e.text)).toEqual(['on blank']);
    expect((await get(t.tokens.member, 'activity')).body.data.map((e) => e.text).sort()).toEqual(['on blank', 'on sprint']);
  });

  test('an entry written before display ids were stored, whose card is gone, has no card id', async () => {
    const t = await team();
    await ActivityLog.create({ actor: t.owner._id, board: t.sprint.id, card: new mongoose.Types.ObjectId(), text: 'deleted TND-9' });
    expect((await get(t.tokens.owner, 'activity')).body.data[0].cardId).toBeNull();
  });

  test('refuses a request without a session or a workspace', async () => {
    await team();
    expect((await get(null, 'activity')).status).toBe(401);
    expect((await get(await signIn(await person('Lone', 5)), 'activity')).body).toEqual(NO_WORKSPACE);
  });
});
