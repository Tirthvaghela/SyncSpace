import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Card, Membership, User } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { outbox } from '../../src/services/email/emailService.js';
import { useTestDatabase } from '../setup/database.js';
import {
  SECRET, connected, createBoard, join, pause, person, signIn, startRealtimeServer, workspaceOf,
} from './helpers.js';

// notification:new goes out before the board event of the same change (the mock notifies
// first), even when preparing the notification is slow, and before the HTTP response; the
// email follows both. Card edits, comment creates and edits, and access requests. Standalone.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

let passwordHash;
let rt;
let seq = 0;
const mid = () => { seq += 1; return `m_order_${seq}`; };
const cid = () => { seq += 1; return `c_order_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword('correct-horse-battery-9'); });
beforeEach(async () => {
  outbox.length = 0;
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  rt = await startRealtimeServer();
});
afterEach(async () => {
  await rt.stop();
  jest.restoreAllMocks();
});

function record(client) {
  const events = [];
  client.onAny((name, payload) => events.push({ name, payload }));
  return events;
}
async function until(check, ms = 3000) {
  const start = Date.now();
  while (!(await check()) && Date.now() - start < ms) await pause(20);
}
const quiet = () => pause(400);
const authed = (call, token) => call.set('Authorization', `Bearer ${token}`);

// Owner and member, both connected and in the board room; a card with no assignees.
async function team() {
  const [owner, member] = await Promise.all([person('Tirth', 1, passwordHash), person('Mimansa', 3, passwordHash)]);
  const workspace = await workspaceOf(owner, 'team-3', [[member, 'member']]);
  const tokens = { owner: await signIn(owner), member: await signIn(member) };
  const board = await createBoard(tokens.owner);
  const { lists } = (await authed(request(app).get(`/api/boards/${board.id}`), tokens.owner)).body.data;
  const { card } = (await authed(request(app).post(`/api/boards/${board.id}/cards`), tokens.owner)
    .send({ listId: lists[1].id, title: 'Card', position: 1, clientMutationId: mid() }).expect(201)).body.data;
  await authed(request(app).patch(`/api/cards/${card.id}`), tokens.owner).send({ changes: { assigneeIds: [] }, clientMutationId: mid() }).expect(200);
  const sockets = { owner: await connected(rt.connect({ token: tokens.owner })), member: await connected(rt.connect({ token: tokens.member })) };
  for (const socket of Object.values(sockets)) await join(socket, { boardId: board.id });
  const seen = { owner: record(sockets.owner), member: record(sockets.member) };
  outbox.length = 0;
  return { owner, member, workspace, tokens, board, card, sockets, seen };
}

// The notification's lookup (card display ids, publicNotifications) waits at a barrier.
function slowNotification() {
  const original = Card.find.bind(Card);
  let release;
  let arrive;
  const gate = new Promise((resolve) => { release = resolve; });
  const reached = new Promise((resolve) => { arrive = resolve; });
  jest.spyOn(Card, 'find').mockImplementationOnce((...args) => {
    arrive();
    const query = original(...args);
    return { then: (ok, ko) => gate.then(() => query).then(ok, ko) };
  });
  return { reached, release };
}

test.each([
  ['an assignment (card:updated)', 'card:updated', (t) => authed(request(app).patch(`/api/cards/${t.card.id}`), t.tokens.owner)
    .send({ changes: { assigneeIds: [String(t.member._id)] }, clientMutationId: mid() })],
  ['a mention (comment:created)', 'comment:created', (t) => authed(request(app).post(`/api/cards/${t.card.id}/comments`), t.tokens.owner)
    .send({ id: cid(), text: '@Mimansa look', reply: false, clientMutationId: mid() })],
])('%s: nothing goes out, no email and no response, until the notification has; then notification:new, the board event and the email', async (_, boardEventName, send) => {
  const t = await team();
  const slow = slowNotification();
  let answered = false;
  const changing = send(t).then((r) => { answered = true; return r; });
  await slow.reached;
  await quiet();
  expect(t.seen.member).toEqual([]);
  expect(t.seen.owner).toEqual([]);
  expect(answered).toBe(false);
  expect(outbox).toEqual([]);
  slow.release();
  expect((await changing).status).toBe(200);
  expect(outbox.map((m) => m.to)).toEqual([t.member.email]); // handed over before the response
  await until(() => t.seen.member.length === 2);
  expect(t.seen.member.map((e) => e.name)).toEqual(['notification:new', boardEventName]);
});

test('a comment edit with a new mention: notification:new before comment:updated, even when slow', async () => {
  const t = await team();
  const { comment } = (await authed(request(app).post(`/api/cards/${t.card.id}/comments`), t.tokens.owner)
    .send({ id: cid(), text: 'hi', reply: false, clientMutationId: mid() }).expect(200)).body.data;
  await until(() => t.seen.member.length === 1);
  t.seen.member.length = 0;
  const slow = slowNotification();
  const changing = authed(request(app).patch(`/api/comments/${comment.id}`), t.tokens.owner).send({ text: '@Mimansa hi', clientMutationId: mid() }).then((r) => r);
  await slow.reached;
  await quiet();
  expect(t.seen.member).toEqual([]);
  slow.release();
  expect((await changing).status).toBe(200);
  await until(() => t.seen.member.length === 2);
  expect(t.seen.member.map((e) => e.name)).toEqual(['notification:new', 'comment:updated']);
});

test('an access request is answered only once the owners\' notification:new has gone out', async () => {
  const t = await team();
  const viewer = await person('Vera', 5, passwordHash);
  await Membership.create({ user: viewer._id, workspace: t.workspace._id, role: 'viewer' });
  await User.updateOne({ _id: viewer._id }, { activeWorkspace: t.workspace._id });
  const token = await signIn(viewer);
  const slow = slowNotification();
  let answered = false;
  const asking = authed(request(app).post('/api/access-requests'), token).send({ page: 'Members' }).then((r) => { answered = true; return r; });
  await slow.reached;
  await quiet();
  expect(answered).toBe(false);
  slow.release();
  expect((await asking).status).toBe(200);
  await until(() => t.seen.owner.length === 1);
  expect(t.seen.owner.map((e) => [e.name, e.payload.text])).toEqual([['notification:new', 'asked for access to Members']]);
  expect(outbox).toEqual([]); // role notifications send no email
});
