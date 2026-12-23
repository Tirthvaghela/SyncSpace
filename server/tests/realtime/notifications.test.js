import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, MutationRecord, Notification, User } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';
import {
  SECRET, connected, createBoard, pause, person, signIn, startRealtimeServer, workspaceOf,
} from './helpers.js';

// notification:new, sent to the recipient's own user room after the change that created the
// notification has committed (the mock's notify(), client/src/mocks/handlers/shared.js).
// Standalone database; boardEventsTransactions.test.js covers a rolled-back transaction.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

let passwordHash;
let rt;
let seq = 0;
const mid = () => { seq += 1; return `m_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword('correct-horse-battery-9'); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  rt = await startRealtimeServer();
});
afterEach(async () => {
  await rt.stop();
  jest.restoreAllMocks();
});

const notificationsOn = (client) => {
  const seen = [];
  client.on('notification:new', (item) => seen.push(item));
  return seen;
};
async function until(list, count, ms = 3000) {
  const start = Date.now();
  while (list.length < count && Date.now() - start < ms) await pause(20);
  return list;
}
const quiet = async (list, ms = 600) => { await pause(ms); return list; };
const api = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
  patch: (path) => request(app).patch(path).set('Authorization', `Bearer ${token}`),
});

// Nobody joins the board room: notifications go to user rooms, not to the board.
async function team() {
  const [owner, member, other, viewer] = await Promise.all([
    person('Tirth', 1, passwordHash), person('Mimansa', 3, passwordHash), person('Priyanka', 2, passwordHash), person('Aadarsh', 4, passwordHash),
  ]);
  await workspaceOf(owner, 'team-3', [[member, 'member'], [other, 'member'], [viewer, 'viewer']]);
  const tokens = { owner: await signIn(owner), member: await signIn(member), other: await signIn(other), viewer: await signIn(viewer) };
  const board = await createBoard(tokens.owner);
  const listId = (await api(tokens.owner).get(`/api/boards/${board.id}`)).body.data.lists[1].id;
  const card = (await api(tokens.owner).post(`/api/boards/${board.id}/cards`).send({ listId, title: 'Card', position: 1, clientMutationId: mid() }).expect(201)).body.data.card;
  const sockets = {
    owner: await connected(rt.connect({ token: tokens.owner })),
    member: await connected(rt.connect({ token: tokens.member })),
    memberTab2: await connected(rt.connect({ token: tokens.member })),
    other: await connected(rt.connect({ token: tokens.other })),
    viewer: await connected(rt.connect({ token: tokens.viewer })),
  };
  const seen = Object.fromEntries(Object.entries(sockets).map(([k, s]) => [k, notificationsOn(s)]));
  return { owner, member, other, viewer, tokens, board, card, sockets, seen };
}
const assign = (t, ids, clientMutationId = mid(), as = 'owner') => api(t.tokens[as]).patch(`/api/cards/${t.card.id}`)
  .send({ changes: { assigneeIds: ids.map(String) }, clientMutationId });

describe('notification:new', () => {
  test('reaches the new assignee on every tab, in the shape of GET /api/notifications', async () => {
    const t = await team();
    await assign(t, [t.owner._id, t.member._id]).expect(200);
    const [onTab1] = await until(t.seen.member, 1);
    const [onTab2] = await until(t.seen.memberTab2, 1);
    const listed = (await api(t.tokens.member).get('/api/notifications').expect(200)).body.data;
    expect(listed).toHaveLength(1);
    expect(onTab1).toEqual(listed[0]);
    expect(onTab2).toEqual(listed[0]);
    expect(onTab1).toEqual({
      id: expect.any(String), userId: String(t.member._id), type: 'assignment', actorId: String(t.owner._id),
      boardId: t.board.id, cardId: t.card.id, text: 'assigned you', quote: null, createdAt: expect.any(String), read: false,
    });
  });

  test('reaches nobody else: not the actor, other members, or a Viewer', async () => {
    const t = await team();
    await assign(t, [t.owner._id, t.member._id]).expect(200);
    await until(t.seen.member, 1);
    await quiet(t.seen.owner);
    expect([t.seen.owner, t.seen.other, t.seen.viewer]).toEqual([[], [], []]);
  });

  test('several new assignees each get their own notification, and only their own', async () => {
    const t = await team();
    await assign(t, [t.member._id, t.other._id]).expect(200);
    const [forMember] = await until(t.seen.member, 1);
    const [forOther] = await until(t.seen.other, 1);
    expect([forMember.userId, forOther.userId]).toEqual([String(t.member._id), String(t.other._id)]);
    expect(forMember.id).not.toBe(forOther.id);
    expect(await quiet(t.seen.member)).toHaveLength(1);
    expect(await Notification.countDocuments()).toBe(2);
  });

  test('nothing is sent when no notification is created: preference off, self-assignment, unshared Viewer', async () => {
    const t = await team();
    await User.updateOne({ _id: t.member._id }, { 'notificationPreferences.assignment.inApp': false });
    await assign(t, [t.member._id]).expect(200);
    await assign(t, [t.member._id, t.owner._id]).expect(200); // the owner adds themselves
    await assign(t, [t.viewer._id]).expect(200); // the board is not shared with the Viewer
    await quiet(t.seen.member);
    expect([t.seen.member, t.seen.owner, t.seen.viewer]).toEqual([[], [], []]);
    expect(await Notification.countDocuments()).toBe(0);
  });

  test('a Viewer the board is shared with is notified', async () => {
    const t = await team();
    await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
    await assign(t, [t.viewer._id]).expect(200);
    expect((await until(t.seen.viewer, 1)).map((n) => n.text)).toEqual(['assigned you']);
  });

  test('arrives only after the notification can be read from the database', async () => {
    const t = await team();
    const found = [];
    t.sockets.member.on('notification:new', async (item) => { found.push(Boolean(await Notification.exists({ _id: item.id }))); });
    await assign(t, [t.member._id]).expect(200);
    expect(await until(found, 1)).toEqual([true]);
  });

  test('a repeated or simultaneous request with the same clientMutationId notifies once', async () => {
    const t = await team();
    const id = mid();
    await assign(t, [t.member._id], id).expect(200);
    await assign(t, [t.member._id], id).expect(200);
    await Promise.all([1, 2, 3].map(() => assign(t, [t.member._id, t.other._id], 'm_same')));
    await quiet(await until(t.seen.other, 1));
    expect(t.seen.member).toHaveLength(1);
    expect(t.seen.other).toHaveLength(1);
    expect(await Notification.countDocuments()).toBe(2);
  });

  test('a refused or failed change notifies nobody', async () => {
    const t = await team();
    const stranger = await person('Stranger', 6, passwordHash);
    await assign(t, [stranger._id]).expect(400); // not a member
    await assign(t, [t.member._id], mid(), 'viewer').expect(403); // a Viewer may not edit
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(MutationRecord, 'updateOne').mockResolvedValueOnce({ modifiedCount: 0 }); // fails after writing; undone by hand
    await assign(t, [t.member._id]).expect(500);
    expect(await quiet(t.seen.member)).toEqual([]);
    expect(await Notification.countDocuments()).toBe(0);
  });

  test('a failure while sending never fails the change', async () => {
    const t = await team();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(Card, 'find').mockRejectedValueOnce(new Error('connection reset'));
    await assign(t, [t.member._id]).expect(200);
    await pause(300);
    expect(console.error).toHaveBeenCalledWith('Could not publish notifications: connection reset');
    expect(await Notification.countDocuments()).toBe(1);
  });

  test('the notification HTTP endpoints work as before on what was sent', async () => {
    const t = await team();
    await assign(t, [t.member._id]).expect(200);
    const [item] = await until(t.seen.member, 1);
    const marked = await api(t.tokens.member).patch(`/api/notifications/${item.id}`).send({ read: true }).expect(200);
    expect(marked.body.data).toEqual({ ...item, read: true });
    await api(t.tokens.member).post('/api/notifications/read-all').expect(200);
    expect((await api(t.tokens.member).get('/api/notifications')).body.data).toEqual([{ ...item, read: true }]);
  });

  test('board events are unchanged alongside notifications', async () => {
    const t = await team();
    await t.sockets.other.timeout(3000).emitWithAck('board:join', { boardId: t.board.id });
    const boardEvents = [];
    t.sockets.other.on('card:updated', (payload) => boardEvents.push(payload));
    await assign(t, [t.member._id]).expect(200);
    const [event] = await until(boardEvents, 1);
    expect(Object.keys(event).sort()).toEqual(['actorId', 'boardId', 'card', 'clientMutationId', 'previous', 'version']);
    expect(event.previous).toEqual({ assigneeIds: [String(t.owner._id)] });
  });
});
