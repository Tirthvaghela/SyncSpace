import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { ActivityLog, Board, Membership, MutationRecord, Notification, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';

// Activity entries and notifications written by card changes, as the frontend mock writes
// them (client/src/mocks/handlers/boards.js). Standalone database: failures are undone by
// hand; cardTransactions.test.js covers the transaction path.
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

const person = (first, n) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`, passwordHash, color: `var(--user-${n})`, verified: true,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const auth = (call, token) => call.set('Authorization', `Bearer ${token}`);
const api = {
  board: (token, body) => auth(request(app).post('/api/boards'), token).send(body),
  open: (token, id) => auth(request(app).get(`/api/boards/${id}`), token),
  add: (token, boardId, body) => auth(request(app).post(`/api/boards/${boardId}/cards`), token).send(body),
  edit: (token, id, changes, clientMutationId = mid()) => auth(request(app).patch(`/api/cards/${id}`), token).send({ changes, clientMutationId }),
  move: (token, id, body) => auth(request(app).patch(`/api/cards/${id}/move`), token).send(body),
  remove: (token, id) => auth(request(app).delete(`/api/cards/${id}`), token).send({ clientMutationId: mid() }),
  template: (token, id, template) => auth(request(app).post(`/api/boards/${id}/template`), token).send({ template }),
  activity: (token) => auth(request(app).get('/api/activity'), token),
  notifications: (token) => auth(request(app).get('/api/notifications'), token),
};

async function team() {
  const [owner, member, other, viewer] = await Promise.all([person('Tirth', 1), person('Mimansa', 3), person('Priyanka', 2), person('Aadarsh', 4)]);
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [member, 'member'], [other, 'member'], [viewer, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const tokens = { owner: await signIn(owner), member: await signIn(member), other: await signIn(other), viewer: await signIn(viewer) };
  const board = (await api.board(tokens.owner, { name: 'Sprint', template: 'sprint' }).expect(201)).body.data;
  const lists = Object.fromEntries((await api.open(tokens.owner, board.id)).body.data.lists.map((l) => [l.name, l.id]));
  const card = (await api.add(tokens.owner, board.id, { listId: lists['To do'], title: 'Card', position: 1, clientMutationId: mid() }).expect(201)).body.data.card;
  return { owner, member, other, viewer, workspace, tokens, board, lists, card };
}
// Activity texts, oldest first.
const texts = async () => (await ActivityLog.find().sort({ createdAt: 1, _id: 1 })).map((a) => a.text);
const notes = () => Notification.find().sort({ _id: 1 }).lean();
const id = (user) => String(user._id);

describe('activity entries', () => {
  test('adding a card logs "created", with the actor, board and card, shown in the mock shape', async () => {
    const t = await team();
    expect(await texts()).toEqual([`created ${t.card.id}`]);
    const { body } = await api.activity(t.tokens.member).expect(200);
    expect(body.data).toEqual([{ id: expect.any(String), userId: id(t.owner), boardId: t.board.id, cardId: t.card.id, text: `created ${t.card.id}`, createdAt: expect.any(String) }]);
  });

  test('creating a board or applying a template logs nothing, as in the mock', async () => {
    const t = await team();
    const empty = (await api.board(t.tokens.owner, { name: 'Empty', template: 'blank' }).expect(201)).body.data;
    await api.template(t.tokens.owner, empty.id, 'bugs').expect(200);
    expect(await texts()).toEqual([`created ${t.card.id}`]);
  });

  test.each([
    [{ title: 'Renamed' }, ['changed the title']],
    [{ description: '<p>Hi</p>' }, ['changed the description']],
    [{ priority: 'urgent' }, ['changed priority to urgent']],
    [{ dueDate: '2026-12-05' }, ['changed due date none → Dec 5']],
    [{ labels: ['ui'] }, ['changed the labels']],
    [{ checklist: [{ id: 'k_1', text: 'Step', done: false }] }, ['edited the checklist']],
    [{ title: 'Renamed', priority: 'low' }, ['changed the title', 'changed priority to low']],
  ])('editing %j logs %j', async (changes, expected) => {
    const t = await team();
    await api.edit(t.tokens.member, t.card.id, changes).expect(200);
    expect(await texts()).toEqual([`created ${t.card.id}`, ...expected]);
    expect((await ActivityLog.findOne({ text: expected[0] })).actor.toString()).toBe(id(t.member));
  });

  test('a multi-field edit is listed last field first, as the mock lists it', async () => {
    const t = await team();
    await api.edit(t.tokens.member, t.card.id, { title: 'Renamed', priority: 'low' }).expect(200);
    const { body } = await api.activity(t.tokens.owner);
    expect(body.data.map((a) => a.text)).toEqual(['changed priority to low', 'changed the title', `created ${t.card.id}`]);
  });

  test('due dates, checklist ticks and assignees are described like the mock', async () => {
    const t = await team();
    await api.edit(t.tokens.owner, t.card.id, { dueDate: '2026-01-09' }).expect(200);
    await api.edit(t.tokens.owner, t.card.id, { dueDate: null }).expect(200);
    await api.edit(t.tokens.owner, t.card.id, { checklist: [{ id: 'k_1', text: 'Step one', done: false }, { id: 'k_2', text: 'Two', done: false }] }).expect(200);
    await api.edit(t.tokens.owner, t.card.id, { checklist: [{ id: 'k_1', text: 'Step one', done: true }, { id: 'k_2', text: 'Two', done: false }] }).expect(200);
    await api.edit(t.tokens.owner, t.card.id, { checklist: [{ id: 'k_1', text: 'Step one', done: false }, { id: 'k_2', text: 'Two', done: false }] }).expect(200);
    await api.edit(t.tokens.owner, t.card.id, { assigneeIds: [id(t.owner), id(t.member)] }).expect(200);
    expect((await texts()).slice(1)).toEqual([
      'changed due date none → Jan 9',
      'changed due date Jan 9 → none',
      'edited the checklist',
      'checked "Step one"',
      'unchecked "Step one"',
      'changed the assignees',
    ]);
  });

  test('moving to another list logs it; moving within a list does not', async () => {
    const t = await team();
    await api.move(t.tokens.member, t.card.id, { listId: t.lists['To do'], position: 5, clientMutationId: mid() }).expect(200);
    await api.move(t.tokens.member, t.card.id, { listId: t.lists.Done, position: 1, clientMutationId: mid() }).expect(200);
    expect(await texts()).toEqual([`created ${t.card.id}`, `moved ${t.card.id} from To do to Done`]);
  });

  test('deleting logs it; every entry of the card still names it afterwards', async () => {
    const t = await team();
    await api.remove(t.tokens.member, t.card.id).expect(200);
    expect(await texts()).toEqual([`created ${t.card.id}`, `deleted ${t.card.id}`]);
    const { body } = await api.activity(t.tokens.owner);
    expect(body.data.map((a) => [a.text, a.cardId, a.userId])).toEqual([[`deleted ${t.card.id}`, t.card.id, id(t.member)], [`created ${t.card.id}`, t.card.id, id(t.owner)]]);
    expect((await ActivityLog.find()).map((a) => a.cardDisplayId)).toEqual([t.card.id, t.card.id]);
  });

  test('a repeated or simultaneous request logs once', async () => {
    const t = await team();
    const same = mid();
    await api.edit(t.tokens.owner, t.card.id, { priority: 'high' }, same).expect(200);
    await api.edit(t.tokens.owner, t.card.id, { priority: 'high' }, same).expect(200);
    const moveBody = { listId: t.lists.Done, position: 1, clientMutationId: mid() };
    await Promise.all([1, 2, 3].map(() => api.move(t.tokens.owner, t.card.id, moveBody)));
    expect(await texts()).toEqual([`created ${t.card.id}`, 'changed priority to high', `moved ${t.card.id} from To do to Done`]);
  });

  test('refused changes log nothing', async () => {
    const t = await team();
    await api.edit(t.tokens.viewer, t.card.id, { title: 'No' }).expect(403);
    await api.edit(t.tokens.owner, t.card.id, { title: '' }).expect(400);
    await api.move(t.tokens.owner, t.card.id, { listId: 'list_unknown', position: 1, clientMutationId: mid() }).expect(400);
    expect(await texts()).toEqual([`created ${t.card.id}`]);
  });

  test.each([
    ['add', (t) => api.add(t.tokens.owner, t.board.id, { listId: t.lists.Done, title: 'X', position: 1, clientMutationId: mid() })],
    ['edit', (t) => api.edit(t.tokens.owner, t.card.id, { title: 'X', assigneeIds: [id(t.member)] })],
    ['move', (t) => api.move(t.tokens.owner, t.card.id, { listId: t.lists.Done, position: 1, clientMutationId: mid() })],
    ['delete', (t) => api.remove(t.tokens.owner, t.card.id)],
  ])('a failed %s leaves no activity entry or notification behind', async (name, send) => {
    const t = await team();
    jest.spyOn(MutationRecord, 'updateOne').mockResolvedValueOnce({ modifiedCount: 0 }); // fails after everything was written
    expect((await send(t)).status).toBe(500);
    expect(await texts()).toEqual([`created ${t.card.id}`]);
    expect(await Notification.countDocuments()).toBe(0);
  });
});

describe('assignment notifications', () => {
  test('a newly assigned person is notified, in the mock shape', async () => {
    const t = await team();
    await api.edit(t.tokens.owner, t.card.id, { assigneeIds: [id(t.owner), id(t.member)] }).expect(200);
    const { body } = await api.notifications(t.tokens.member).expect(200);
    expect(body.data).toEqual([{
      id: expect.any(String), userId: id(t.member), type: 'assignment', actorId: id(t.owner), boardId: t.board.id,
      cardId: t.card.id, text: 'assigned you', quote: null, createdAt: expect.any(String), read: false,
    }]);
    expect((await api.notifications(t.tokens.owner)).body.data).toEqual([]);
  });

  test('only people added by this change; not those already assigned, removed, or the person making it', async () => {
    const t = await team();
    await api.edit(t.tokens.owner, t.card.id, { assigneeIds: [id(t.owner), id(t.member)] }).expect(200);
    await api.edit(t.tokens.member, t.card.id, { assigneeIds: [id(t.member), id(t.other)] }).expect(200); // owner removed, member kept, other added
    await api.edit(t.tokens.other, t.card.id, { assigneeIds: [id(t.member), id(t.other)] }).expect(200); // nothing new
    const all = await notes();
    expect(all.map((n) => [String(n.recipient), String(n.actor)])).toEqual([[id(t.member), id(t.owner)], [id(t.other), id(t.member)]]);
  });

  test('assigning yourself notifies nobody, while the others added with you are notified', async () => {
    const t = await team();
    await api.edit(t.tokens.member, t.card.id, { assigneeIds: [id(t.member)] }).expect(200); // the owner is dropped, the member adds themselves
    expect(await Notification.countDocuments()).toBe(0);
    await api.edit(t.tokens.other, t.card.id, { assigneeIds: [id(t.member), id(t.other), id(t.owner)] }).expect(200);
    expect((await notes()).map((n) => String(n.recipient))).toEqual([id(t.owner)]);
  });

  test('adding a card notifies nobody: its creator is its only assignee', async () => {
    const t = await team();
    await api.add(t.tokens.member, t.board.id, { listId: t.lists.Done, title: 'Mine', position: 1, clientMutationId: mid() }).expect(201);
    expect(await Notification.countDocuments()).toBe(0);
  });

  test('a Viewer is notified only about a board shared with them', async () => {
    const t = await team();
    await api.edit(t.tokens.owner, t.card.id, { assigneeIds: [id(t.viewer)] }).expect(200);
    expect(await Notification.countDocuments()).toBe(0);
    await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
    await api.edit(t.tokens.owner, t.card.id, { assigneeIds: [] }).expect(200);
    await api.edit(t.tokens.owner, t.card.id, { assigneeIds: [id(t.viewer)] }).expect(200);
    expect((await api.notifications(t.tokens.viewer)).body.data.map((n) => n.text)).toEqual(['assigned you']);
  });

  test('someone who turned off in-app assignment notifications is not notified', async () => {
    const t = await team();
    await User.updateOne({ _id: t.member._id }, { 'notificationPreferences.assignment.inApp': false });
    await api.edit(t.tokens.owner, t.card.id, { assigneeIds: [id(t.member), id(t.other)] }).expect(200);
    expect((await notes()).map((n) => String(n.recipient))).toEqual([id(t.other)]);
  });

  test('nobody outside the workspace can be assigned, so nobody there is notified', async () => {
    const t = await team();
    const stranger = await person('Stranger', 6);
    await api.edit(t.tokens.owner, t.card.id, { assigneeIds: [id(stranger)] }).expect(400);
    expect(await Notification.countDocuments()).toBe(0);
  });

  test('a repeated or simultaneous assignment notifies once', async () => {
    const t = await team();
    const same = mid();
    const responses = await Promise.all([1, 2, 3].map(() => api.edit(t.tokens.owner, t.card.id, { assigneeIds: [id(t.member)] }, same)));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    await api.edit(t.tokens.owner, t.card.id, { assigneeIds: [id(t.member)] }, same).expect(200);
    expect(await Notification.countDocuments()).toBe(1);
  });

  test('editing other fields notifies nobody', async () => {
    const t = await team();
    await api.edit(t.tokens.member, t.card.id, { title: 'Renamed', priority: 'high' }).expect(200);
    expect(await Notification.countDocuments()).toBe(0);
  });
});
