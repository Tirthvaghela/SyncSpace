import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, List, Membership, Notification, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { MAX_NOTIFICATIONS } from '../../src/services/notificationService.js';
import { useTestDatabase } from '../setup/database.js';

// GET /api/notifications: read-only, from the Notification collection. Nothing creates
// notifications yet, so these tests write them directly.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(20_000);

let passwordHash;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => { await Promise.all(rateLimitStores.map((store) => store.resetAll())); });

const person = (first, n) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`, passwordHash, color: `var(--user-${n})`, verified: true,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const list = (token) => {
  const call = request(app).get('/api/notifications');
  return token ? call.set('Authorization', `Bearer ${token}`) : call;
};
async function team() {
  const [owner, member, viewer] = await Promise.all([person('Tirth', 1), person('Mimansa', 3), person('Priyanka', 4)]);
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [member, 'member'], [viewer, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const board = await Board.create({ workspace: workspace._id, name: 'Sprint' });
  const todo = await List.create({ board: board._id, name: 'To do', position: 1 });
  const card = await Card.create({ board: board._id, list: todo._id, position: 1, title: 'Card' });
  return { owner, member, viewer, workspace, board, card };
}
const at = (seconds) => new Date(Date.UTC(2026, 11, 1, 10, 0, seconds));

describe('GET /api/notifications', () => {
  test('is an empty list for someone with no notifications', async () => {
    const t = await team();
    expect((await list(await signIn(t.member)).expect(200)).body).toEqual({ success: true, message: 'OK', data: [] });
  });

  test("returns the person's own notifications, newest first, in the mock's shape", async () => {
    const t = await team();
    const mention = await Notification.create({ recipient: t.member._id, type: 'mention', actor: t.owner._id, board: t.board._id, card: t.card._id, text: 'mentioned you in', quote: '@Mimansa look', createdAt: at(2) });
    const due = await Notification.create({ recipient: t.member._id, type: 'due', board: t.board._id, card: t.card._id, text: 'is due in 3 days', read: true, createdAt: at(1) });
    await Notification.create({ recipient: t.owner._id, type: 'role', text: 'not for Mimansa', createdAt: at(3) });
    const { body } = await list(await signIn(t.member)).expect(200);
    expect(body.data).toEqual([
      { id: String(mention._id), userId: String(t.member._id), type: 'mention', actorId: String(t.owner._id), boardId: String(t.board._id), cardId: t.card.displayId, text: 'mentioned you in', quote: '@Mimansa look', createdAt: at(2).toISOString(), read: false },
      { id: String(due._id), userId: String(t.member._id), type: 'due', actorId: null, boardId: String(t.board._id), cardId: t.card.displayId, text: 'is due in 3 days', quote: null, createdAt: at(1).toISOString(), read: true },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/_id|__v|recipient|passwordHash/);
  });

  test('shows a board notification only while the person may still open that board', async () => {
    const t = await team();
    await Notification.create({ recipient: t.viewer._id, type: 'assignment', actor: t.owner._id, board: t.board._id, card: t.card._id, text: 'assigned you' });
    await Notification.create({ recipient: t.viewer._id, type: 'role', actor: t.owner._id, text: 'made you a Viewer' });
    const token = await signIn(t.viewer);
    expect((await list(token)).body.data.map((n) => n.text)).toEqual(['made you a Viewer']); // board not shared with them
    await Board.updateOne({ _id: t.board._id }, { viewers: [t.viewer._id] });
    expect((await list(token)).body.data.map((n) => n.text).sort()).toEqual(['assigned you', 'made you a Viewer']);
  });

  test("hides notifications about another workspace's boards, and keeps board-free ones without a workspace", async () => {
    const t = await team();
    const other = await Workspace.create({ name: 'Other', slug: 'other', badge: 'O', owner: t.owner._id });
    const theirs = await Board.create({ workspace: other._id, name: 'Theirs' });
    await Notification.create({ recipient: t.member._id, type: 'comment', actor: t.owner._id, board: theirs._id, text: 'commented on' });
    await Notification.create({ recipient: t.member._id, type: 'role', text: 'workspace event' });
    const token = await signIn(t.member);
    expect((await list(token)).body.data.map((n) => n.text)).toEqual(['workspace event']);
    await Membership.deleteOne({ user: t.member._id }); // no workspace any more
    expect((await list(token)).body.data.map((n) => n.text)).toEqual(['workspace event']);
  });

  test('a notification about a deleted card keeps its board but has no card id', async () => {
    const t = await team();
    await Notification.create({ recipient: t.member._id, type: 'mention', actor: t.owner._id, board: t.board._id, card: t.card._id, text: 'mentioned you in' });
    await Card.deleteOne({ _id: t.card._id });
    expect((await list(await signIn(t.member))).body.data[0]).toMatchObject({ boardId: String(t.board._id), cardId: null });
  });

  test(`returns at most the latest ${MAX_NOTIFICATIONS}`, async () => {
    const t = await team();
    await Notification.insertMany(Array.from({ length: MAX_NOTIFICATIONS + 5 }, (_, i) => ({ recipient: t.member._id, type: 'role', text: `n${i}`, createdAt: at(i) })));
    const { body } = await list(await signIn(t.member));
    expect(body.data).toHaveLength(MAX_NOTIFICATIONS);
    expect(body.data[0].text).toBe(`n${MAX_NOTIFICATIONS + 4}`);
  });

  test('refuses a request without a valid session', async () => {
    await team();
    for (const token of [null, 'not.a.jwt']) {
      const response = await list(token);
      expect(response.status).toBe(401);
      expect(response.body).toEqual({ success: false, message: 'Your session has ended. Log in again.' });
    }
  });
});

const setRead = (token, id, body) => {
  const call = request(app).patch(`/api/notifications/${id}`);
  return (token ? call.set('Authorization', `Bearer ${token}`) : call).send(body);
};
const readAll = (token) => {
  const call = request(app).post('/api/notifications/read-all');
  return token ? call.set('Authorization', `Bearer ${token}`) : call;
};
const NOT_FOUND = { success: false, message: 'Notification not found.' };
async function inbox() {
  const t = await team();
  const mention = await Notification.create({ recipient: t.member._id, type: 'mention', actor: t.owner._id, board: t.board._id, card: t.card._id, text: 'mentioned you in', createdAt: at(3) });
  const role = await Notification.create({ recipient: t.member._id, type: 'role', actor: t.owner._id, text: 'made you a Member', createdAt: at(2) });
  const old = await Notification.create({ recipient: t.member._id, type: 'due', board: t.board._id, card: t.card._id, text: 'is due today', read: true, createdAt: at(1) });
  const ownersOwn = await Notification.create({ recipient: t.owner._id, type: 'comment', actor: t.member._id, board: t.board._id, text: 'commented on', createdAt: at(4) });
  return { ...t, mention, role, old, ownersOwn, token: await signIn(t.member) };
}
const readFlags = async (token) => (await list(token)).body.data.map((n) => [n.text, n.read]);

describe('PATCH /api/notifications/:id', () => {
  test('marks one notification read and answers with it, in the listing shape', async () => {
    const t = await inbox();
    const response = await setRead(t.token, t.mention._id, { read: true });
    expect(response.status).toBe(200);
    const listed = (await list(t.token)).body.data.find((n) => n.id === String(t.mention._id));
    expect(response.body).toEqual({ success: true, message: 'OK', data: listed });
    expect(listed.read).toBe(true);
    expect(await readFlags(t.token)).toEqual([['mentioned you in', true], ['made you a Member', false], ['is due today', true]]);
  });

  test('marks one notification unread again', async () => {
    const t = await inbox();
    const { body } = await setRead(t.token, t.old._id, { read: false }).expect(200);
    expect(body.data).toMatchObject({ id: String(t.old._id), read: false });
    expect((await Notification.findById(t.old._id)).read).toBe(false);
  });

  test('repeating the same request changes nothing more and answers the same', async () => {
    const t = await inbox();
    const first = await setRead(t.token, t.mention._id, { read: true }).expect(200);
    const again = await setRead(t.token, t.mention._id, { read: true }).expect(200);
    expect(again.body).toEqual(first.body);
    expect(await Notification.countDocuments({ recipient: t.member._id, read: true })).toBe(2);
  });

  test("never touches someone else's notification: it is not found", async () => {
    const t = await inbox();
    const response = await setRead(t.token, t.ownersOwn._id, { read: true });
    expect(response.status).toBe(404);
    expect(response.body).toEqual(NOT_FOUND);
    expect((await Notification.findById(t.ownersOwn._id)).read).toBe(false);
  });

  test('a notification about a board the person can no longer open is not found either', async () => {
    const t = await inbox();
    await Membership.updateOne({ user: t.member._id }, { role: 'viewer' }); // the board is not shared with viewers
    const response = await setRead(t.token, t.mention._id, { read: true });
    expect(response.body).toEqual(NOT_FOUND);
    expect((await Notification.findById(t.mention._id)).read).toBe(false);
    await setRead(t.token, t.role._id, { read: true }).expect(200); // a board-free one still works
  });

  test('unknown and malformed ids are not found', async () => {
    const t = await inbox();
    for (const id of [new Notification()._id, 'not-an-id', 'read-all-x', '{"$ne":null}']) {
      const response = await setRead(t.token, encodeURIComponent(String(id)), { read: true });
      expect(response.status).toBe(404);
      expect(response.body).toEqual(NOT_FOUND);
    }
  });

  test.each([
    [{}, 'The read value is not valid.'],
    [{ read: 'true' }, 'The read value is not valid.'],
    [{ read: 1 }, 'The read value is not valid.'],
    [{ read: null }, 'The read value is not valid.'],
    [{ read: true, recipient: 'x' }, 'Unsupported field: recipient.'],
    [{ read: true, text: 'changed' }, 'Unsupported field: text.'],
    [[true], 'Check the form and try again.'],
  ])('refuses the body %j with 400, and changes nothing', async (body, message) => {
    const t = await inbox();
    const response = await setRead(t.token, t.mention._id, body);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ success: false, message });
    expect(await Notification.findById(t.mention._id)).toMatchObject({ read: false, text: 'mentioned you in' });
  });

  test('refuses a request without a session (401) and an unverified account (403)', async () => {
    const t = await inbox();
    for (const token of [null, 'not.a.jwt']) expect((await setRead(token, t.mention._id, { read: true })).status).toBe(401);
    await User.updateOne({ _id: t.member._id }, { verified: false });
    const response = await setRead(t.token, t.mention._id, { read: true });
    expect(response.status).toBe(403);
    expect(response.body.data).toEqual({ unverified: true });
    expect((await Notification.findById(t.mention._id)).read).toBe(false);
  });
});

describe('POST /api/notifications/read-all', () => {
  test('marks every notification the person sees as read, answers null, and keeps the order', async () => {
    const t = await inbox();
    const response = await readAll(t.token);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, message: 'OK', data: null });
    expect(await readFlags(t.token)).toEqual([['mentioned you in', true], ['made you a Member', true], ['is due today', true]]);
    expect((await Notification.findById(t.ownersOwn._id)).read).toBe(false); // someone else's stays unread
  });

  test('leaves notifications the person cannot see alone', async () => {
    const t = await inbox();
    await Membership.updateOne({ user: t.member._id }, { role: 'viewer' });
    await readAll(t.token).expect(200);
    expect((await Notification.findById(t.mention._id)).read).toBe(false);
    expect((await Notification.findById(t.role._id)).read).toBe(true);
  });

  test('works with nothing to mark, and when repeated', async () => {
    const t = await team();
    const token = await signIn(t.member);
    expect((await readAll(token).expect(200)).body.data).toBeNull();
    await Notification.create({ recipient: t.member._id, type: 'role', text: 'once' });
    await readAll(token).expect(200);
    await readAll(token).expect(200);
    expect(await readFlags(token)).toEqual([['once', true]]);
  });

  test('ignores any body, so it cannot be steered to other notifications', async () => {
    const t = await inbox();
    await request(app).post('/api/notifications/read-all').set('Authorization', `Bearer ${t.token}`).send({ recipient: String(t.owner._id), ids: [String(t.ownersOwn._id)] }).expect(200);
    expect((await Notification.findById(t.ownersOwn._id)).read).toBe(false);
  });

  test('refuses a request without a session (401) and an unverified account (403)', async () => {
    const t = await inbox();
    expect((await readAll(null)).status).toBe(401);
    await User.updateOne({ _id: t.member._id }, { verified: false });
    expect((await readAll(t.token)).status).toBe(403);
    expect(await Notification.countDocuments({ recipient: t.member._id, read: false })).toBe(2);
  });
});
