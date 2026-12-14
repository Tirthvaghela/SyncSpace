import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { ActivityLog, Card, List, Membership, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';
import { CLIENT_URL, connected, join, pause, startRealtimeServer } from '../realtime/helpers.js';

// The Kanban workflow (src/services/cardService.js moveCard, createCard): cards move forward and
// back between a board's lists, in the board's own list order; entering a "done" list records when
// (completedAt), leaving one clears it and is logged as reopening; history and real-time events
// follow every move. Being done is still the list's stage alone.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(30_000);

const NO_PERMISSION = { success: false, message: "You don't have permission to do that." };
const CARD_GONE = { success: false, message: 'This card does not exist or was removed.' };
const LIST_GONE = { success: false, message: 'That list no longer exists.' };

let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_flow_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => { await Promise.all(rateLimitStores.map((store) => store.resetAll())); });
afterEach(() => { jest.restoreAllMocks(); });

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
const auth = (call, token) => call.set('Authorization', `Bearer ${token}`);
const api = {
  board: (token, body) => auth(request(app).post('/api/boards'), token).send(body),
  open: (token, id) => auth(request(app).get(`/api/boards/${id}`), token),
  add: (token, boardId, body) => auth(request(app).post(`/api/boards/${boardId}/cards`), token).send(body),
  edit: (token, id, body) => auth(request(app).patch(`/api/cards/${id}`), token).send(body),
  move: (token, id, body) => auth(request(app).patch(`/api/cards/${id}/move`), token).send(body),
  history: (token, id) => auth(request(app).get(`/api/cards/${id}/activity`), token),
};

// A Sprint board (Backlog, To do, In progress, Review, Done) with card A in To do.
async function team() {
  const [owner, member, viewer] = await Promise.all([person('Tirth', 1), person('Priyanka', 2), person('Mimansa', 3)]);
  const workspace = await workspaceOf(owner, 'team-3', [[member, 'member'], [viewer, 'viewer']]);
  const tokens = { owner: await signIn(owner), member: await signIn(member), viewer: await signIn(viewer) };
  const board = (await api.board(tokens.owner, { name: 'Sprint', template: 'sprint' }).expect(201)).body.data;
  const lists = Object.fromEntries((await api.open(tokens.owner, board.id)).body.data.lists.map((l) => [l.name, l.id]));
  const card = (await api.add(tokens.owner, board.id, { listId: lists['To do'], title: 'Reconnect and replay', position: 1, clientMutationId: mid() }).expect(201)).body.data.card;
  return { owner, member, viewer, workspace, tokens, board, lists, card };
}
const to = (t, listName, position = 1) => ({ listId: t.lists[listName], position, clientMutationId: mid() });
const saved = (t) => Card.findOne({ displayId: t.card.id });
const listOf = async (t) => (await List.findById((await saved(t)).list)).name;
const texts = async (t) => (await api.history(t.tokens.owner, t.card.id).expect(200)).body.data.map((a) => a.text);

describe('forward and back', () => {
  test('forward through every list: saved in MongoDB, done only in Done, logged as moves', async () => {
    const t = await team();
    for (const name of ['In progress', 'Review', 'Done']) {
      const { body } = await api.move(t.tokens.member, t.card.id, to(t, name)).expect(200);
      expect(await listOf(t)).toBe(name);
      expect(body.data.card).toMatchObject({ listId: t.lists[name], done: name === 'Done' });
    }
    expect((await texts(t)).slice(0, 3)).toEqual([
      `moved ${t.card.id} from Review to Done`, `moved ${t.card.id} from In progress to Review`, `moved ${t.card.id} from To do to In progress`,
    ]);
  });

  test('back to an earlier list is allowed, and reads as going back (by the board\'s order, not the names)', async () => {
    const t = await team();
    await api.move(t.tokens.owner, t.card.id, to(t, 'Review')).expect(200);
    await api.move(t.tokens.member, t.card.id, to(t, 'In progress')).expect(200);
    await api.move(t.tokens.member, t.card.id, to(t, 'Backlog')).expect(200); // two lists back, to an empty list
    expect(await listOf(t)).toBe('Backlog');
    expect((await texts(t)).slice(0, 3)).toEqual([
      `moved ${t.card.id} from In progress back to Backlog`, `moved ${t.card.id} from Review back to In progress`, `moved ${t.card.id} from To do to Review`,
    ]);
    // Renamed lists keep their place: the order decides, not the names.
    await List.updateOne({ _id: t.lists.Backlog }, { $set: { name: 'Zeta' } });
    await api.move(t.tokens.member, t.card.id, to(t, 'Review')).expect(200);
    expect((await texts(t))[0]).toBe(`moved ${t.card.id} from Zeta to Review`);
  });

  test('every other field of the card survives the round trip', async () => {
    const t = await team();
    const changes = { description: '<p>Notes</p>', labels: ['infra'], priority: 'high', dueDate: '2026-12-20', startDate: '2026-12-10', assigneeIds: [String(t.member._id)], checklist: [{ id: 'k_1', text: 'Step', done: true }] };
    await api.edit(t.tokens.owner, t.card.id, { changes, clientMutationId: mid() }).expect(200);
    for (const name of ['Done', 'Review', 'Done', 'To do']) await api.move(t.tokens.owner, t.card.id, to(t, name)).expect(200);
    const card = (await api.open(t.tokens.owner, t.board.id)).body.data.cards.find((c) => c.id === t.card.id);
    expect(card).toMatchObject(changes);
  });
});

describe('completing and reopening', () => {
  test('entering Done records when; leaving it clears it and is logged as reopening', async () => {
    const t = await team();
    expect((await saved(t)).completedAt).toBeNull();
    const before = Date.now();
    const done = (await api.move(t.tokens.owner, t.card.id, to(t, 'Done')).expect(200)).body.data.card;
    const completedAt = (await saved(t)).completedAt;
    expect(completedAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(done).toMatchObject({ done: true, completedAt: completedAt.toISOString() });

    const reopened = (await api.move(t.tokens.member, t.card.id, to(t, 'Review')).expect(200)).body.data.card;
    expect(reopened).toMatchObject({ done: false, completedAt: null });
    expect((await saved(t)).completedAt).toBeNull();
    expect((await texts(t))[0]).toBe(`reopened ${t.card.id}, moving it from Done back to Review`);
    // History keeps both: completed, then reopened.
    expect((await texts(t)).slice(0, 2)).toEqual([`reopened ${t.card.id}, moving it from Done back to Review`, `moved ${t.card.id} from To do to Done`]);
  });

  test('Done → In progress reopens too; completing again records a new time', async () => {
    const t = await team();
    await api.move(t.tokens.owner, t.card.id, to(t, 'Done')).expect(200);
    const first = (await saved(t)).completedAt;
    await api.move(t.tokens.owner, t.card.id, to(t, 'In progress')).expect(200);
    expect((await texts(t))[0]).toBe(`reopened ${t.card.id}, moving it from Done back to In progress`);
    await pause(20);
    await api.move(t.tokens.owner, t.card.id, to(t, 'Done')).expect(200);
    expect((await saved(t)).completedAt.getTime()).toBeGreaterThan(first.getTime());
  });

  test('a move inside Done keeps the completion time, and logs nothing', async () => {
    const t = await team();
    await api.move(t.tokens.owner, t.card.id, to(t, 'Done', 1)).expect(200);
    const first = (await saved(t)).completedAt;
    const logged = await ActivityLog.countDocuments();
    await api.move(t.tokens.owner, t.card.id, to(t, 'Done', 5)).expect(200);
    expect((await saved(t)).completedAt.getTime()).toBe(first.getTime());
    expect(await ActivityLog.countDocuments()).toBe(logged);
  });

  test('a card added straight to Done is completed when added', async () => {
    const t = await team();
    const card = (await api.add(t.tokens.owner, t.board.id, { listId: t.lists.Done, title: 'Already shipped', position: 1, clientMutationId: mid() }).expect(201)).body.data.card;
    expect(card).toMatchObject({ done: true, completedAt: expect.any(String) });
    expect((await Card.findOne({ displayId: card.id })).completedAt).toBeInstanceOf(Date);
  });

  test('a card done before completion was recorded reports none, and reopens as usual', async () => {
    const t = await team();
    await api.move(t.tokens.owner, t.card.id, to(t, 'Done')).expect(200);
    await Card.collection.updateOne({ displayId: t.card.id }, { $unset: { completedAt: '' } });
    const card = (await api.open(t.tokens.owner, t.board.id)).body.data.cards.find((c) => c.id === t.card.id);
    expect(card).toMatchObject({ done: true, completedAt: null });
    await api.move(t.tokens.owner, t.card.id, to(t, 'Review')).expect(200);
    expect((await saved(t)).completedAt).toBeNull();
  });

  test('board counts follow: done counts only cards in Done', async () => {
    const t = await team();
    const count = async () => (await auth(request(app).get('/api/boards'), t.tokens.owner).expect(200)).body.data.find((b) => b.id === t.board.id).counts;
    await api.move(t.tokens.owner, t.card.id, to(t, 'Done')).expect(200);
    expect(await count()).toMatchObject({ total: 1, done: 1 });
    await api.move(t.tokens.owner, t.card.id, to(t, 'Review')).expect(200);
    expect(await count()).toMatchObject({ total: 1, done: 0, review: 1 });
  });
});

describe('who may move, and where to', () => {
  test('a Viewer may not move a card, in either direction, and nothing changes', async () => {
    const t = await team();
    await api.move(t.tokens.owner, t.card.id, to(t, 'Done')).expect(200);
    const before = await saved(t);
    for (const name of ['Review', 'Backlog']) expect((await api.move(t.tokens.viewer, t.card.id, to(t, name))).body).toEqual(NO_PERMISSION);
    const after = await saved(t);
    expect([String(after.list), after.completedAt?.getTime(), after.version]).toEqual([String(before.list), before.completedAt.getTime(), before.version]);
  });

  test('another workspace can neither move the card nor be moved into', async () => {
    const t = await team();
    const stranger = await person('Otto', 4);
    await workspaceOf(stranger, 'other-team');
    const strangerToken = await signIn(stranger);
    expect((await api.move(strangerToken, t.card.id, to(t, 'Done'))).body).toEqual(CARD_GONE);
    const theirs = (await api.board(strangerToken, { name: 'Theirs', template: 'sprint' }).expect(201)).body.data;
    const theirDone = (await api.open(strangerToken, theirs.id)).body.data.lists.find((l) => l.name === 'Done').id;
    const res = await api.move(t.tokens.owner, t.card.id, { listId: theirDone, position: 1, clientMutationId: mid() });
    expect(res.body).toEqual(LIST_GONE); // a list of another board, as a stale or invalid reference
    expect(await listOf(t)).toBe('To do');
    expect((await saved(t)).completedAt).toBeNull();
  });

  test('a repeated request (same clientMutationId) moves once and logs once', async () => {
    const t = await team();
    const body = to(t, 'Done');
    const first = (await api.move(t.tokens.owner, t.card.id, body).expect(200)).body;
    const again = (await api.move(t.tokens.owner, t.card.id, body).expect(200)).body;
    expect(again).toEqual(first);
    expect((await texts(t)).filter((x) => x.startsWith('moved'))).toHaveLength(1);
  });

  test('two people moving the card at once: both answer, and it ends in one list with a matching completion time', async () => {
    const t = await team();
    const results = await Promise.all([
      api.move(t.tokens.owner, t.card.id, to(t, 'Done')),
      api.move(t.tokens.member, t.card.id, to(t, 'Review')),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    const card = await saved(t);
    const list = await List.findById(card.list);
    expect(['Done', 'Review']).toContain(list.name);
    expect(Boolean(card.completedAt)).toBe(list.name === 'Done'); // never a completion time outside Done
    expect(card.version).toBe(3); // created at 1, moved twice
    expect((await texts(t)).filter((x) => /^(moved|reopened)/.test(x))).toHaveLength(2);
  });
});

describe('real time', () => {
  let rt;
  beforeEach(async () => { rt = await startRealtimeServer(); });
  afterEach(async () => { await rt.stop(); });

  test('the others on the board get card:moved with the new list and completion; a Viewer in the room does too', async () => {
    const t = await team();
    const sockets = {};
    for (const who of ['owner', 'member', 'viewer']) {
      sockets[who] = await connected(rt.connect({ token: t.tokens[who] }));
      sockets[who].events = [];
      sockets[who].on('card:moved', (payload) => sockets[who].events.push(payload));
    }
    await request(app).put(`/api/boards/${t.board.id}/viewers/${t.viewer._id}`).set('Authorization', `Bearer ${t.tokens.owner}`).set('Origin', CLIENT_URL).send({ clientMutationId: mid() });
    for (const who of ['owner', 'member', 'viewer']) await join(sockets[who], { boardId: t.board.id });

    const body = to(t, 'Done');
    await api.move(t.tokens.owner, t.card.id, body).expect(200);
    await pause(400);
    for (const who of ['member', 'viewer']) {
      expect(sockets[who].events).toHaveLength(1);
      expect(sockets[who].events[0]).toMatchObject({ actorId: String(t.owner._id), fromListId: t.lists['To do'], card: { id: t.card.id, listId: t.lists.Done, done: true, completedAt: expect.any(String) } });
    }
    // The mover's own tab gets it with its clientMutationId, which the client already applied.
    expect(sockets.owner.events[0]).toMatchObject({ clientMutationId: body.clientMutationId });

    await api.move(t.tokens.member, t.card.id, to(t, 'Review')).expect(200);
    await pause(400);
    expect(sockets.owner.events.at(-1)).toMatchObject({ fromListId: t.lists.Done, card: { listId: t.lists.Review, done: false, completedAt: null } });
  });
});
