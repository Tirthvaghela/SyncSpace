import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { ActivityLog, Board, Card, Counter, List } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { supportsTransactions } from '../../src/services/workspaceService.js';
import { useTestDatabase } from '../setup/database.js';
import {
  SECRET, connected, createBoard, join, pause, person, signIn, startRealtimeServer, workspaceOf,
} from '../realtime/helpers.js';

// Adding a card (POST /api/boards/:id/cards) while a template replaces the board's lists
// (POST /api/boards/:id/template), on a standalone server: no transactions, so each request
// undoes its own writes when it sees the other. The interleavings are forced with barriers: a
// model call pauses until the test lets it go, so no timing is involved. Whatever the order,
// no card may be left on a list that no longer exists.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

const LIST_GONE = { success: false, message: 'That list no longer exists.' };
const HAS_CARDS = { success: false, message: 'This board already has cards.' };

let passwordHash;
let rt;
let seq = 0;
const mid = () => { seq += 1; return `m_race_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword('correct-horse-battery-9'); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  rt = await startRealtimeServer();
});
afterEach(async () => {
  await rt.stop();
  jest.restoreAllMocks();
});

// Pauses the next call of target[method] once: `reached` resolves when it is called, and the
// call goes on, unchanged, only after `release()`.
function pauseNext(target, method) {
  const original = target[method].bind(target);
  let release;
  let arrive;
  const gate = new Promise((resolve) => { release = resolve; });
  const reached = new Promise((resolve) => { arrive = resolve; });
  jest.spyOn(target, method).mockImplementationOnce(async (...args) => { arrive(); await gate; return original(...args); });
  return { reached, release };
}

// Owner with a fresh sprint board (lists, no cards); a member watching the board room.
async function team() {
  const [owner, member] = await Promise.all([person('Tirth', 1, passwordHash), person('Mimansa', 2, passwordHash)]);
  await workspaceOf(owner, 'team-3', [[member, 'member']]);
  const tokens = { owner: await signIn(owner), member: await signIn(member) };
  const board = await createBoard(tokens.owner);
  const socket = await connected(rt.connect({ token: tokens.member }));
  await join(socket, { boardId: board.id });
  const events = [];
  socket.onAny((name, payload) => events.push({ name, payload }));
  const lists = await List.find({ board: board.id }).sort({ position: 1 }).lean();
  return { owner, tokens, board, lists, events };
}
const addCard = (t, listId, clientMutationId = mid()) => request(app).post(`/api/boards/${t.board.id}/cards`)
  .set('Authorization', `Bearer ${t.tokens.owner}`).send({ listId, title: 'Racing card', position: 1, clientMutationId });
const applyTemplate = (t) => request(app).post(`/api/boards/${t.board.id}/template`)
  .set('Authorization', `Bearer ${t.tokens.owner}`).send({ template: 'bugs' });
// supertest sends a request only once something waits for it; this sends it now.
const send = (call) => call.then((response) => response);
const version = async (t) => (await Board.findById(t.board.id)).version;
const listNames = async (t) => (await List.find({ board: t.board.id }).sort({ position: 1 }).lean()).map((l) => l.name);
const settle = async (t) => { await pause(400); return t.events.map((e) => [e.name, e.payload.version]); };

// The invariant: every card's list exists and belongs to the card's board.
async function orphans() {
  const lists = new Map((await List.find({}, { board: 1 }).lean()).map((l) => [String(l._id), String(l.board)]));
  return (await Card.find({}, { list: 1, board: 1, displayId: 1 }).lean()).filter((c) => lists.get(String(c.list)) !== String(c.board));
}

test('this file runs without transactions', async () => {
  expect(await supportsTransactions()).toBe(false);
});

test('1. the card first, then the template: the template is refused and the card keeps its list', async () => {
  const t = await team();
  const v = await version(t);
  const card = (await addCard(t, String(t.lists[1]._id)).expect(201)).body.data;
  expect((await applyTemplate(t).expect(409)).body).toEqual(HAS_CARDS);
  expect(await orphans()).toEqual([]);
  expect(await listNames(t)).toEqual(['Backlog', 'To do', 'In progress', 'Review', 'Done']);
  expect(card.version).toBe(v + 1);
  expect(await version(t)).toBe(v + 2); // the refused template raised it too, never lowered
  expect(await settle(t)).toEqual([['card:created', v + 1]]);
});

test('2. the template first, then the card on an old list: 400, nothing written', async () => {
  const t = await team();
  const v = await version(t);
  await applyTemplate(t).expect(200);
  expect((await addCard(t, String(t.lists[1]._id)).expect(400)).body).toEqual(LIST_GONE);
  expect(await Card.countDocuments()).toBe(0);
  expect(await ActivityLog.countDocuments()).toBe(0);
  expect(await version(t)).toBe(v + 1);
  expect(await settle(t)).toEqual([['list:moved', v + 1]]);
});

test('3. the card checked its list, then the template replaced the lists, then the card was written: the card is undone (400)', async () => {
  const t = await team();
  const v = await version(t);
  // Paused just after the card's first list check, before anything is written.
  const card = pauseNext(Counter, 'next');
  const adding = send(addCard(t, String(t.lists[1]._id)));
  await card.reached;
  await applyTemplate(t).expect(200);
  card.release();
  expect((await adding).body).toEqual(LIST_GONE);
  expect(await orphans()).toEqual([]);
  expect(await Card.countDocuments()).toBe(0);
  expect(await ActivityLog.countDocuments()).toBe(0); // the card's "created" entry is undone too
  expect(await listNames(t)).toEqual(['New', 'Confirmed', 'Fixing', 'Verified']);
  // The template's version, then the card's, which is kept (never lowered) but sent nowhere.
  expect(await version(t)).toBe(v + 2);
  expect(await settle(t)).toEqual([['list:moved', v + 1]]);
});

test('4. the template checked for cards, then the card was added in full, then the template deleted the lists: the template is undone (409)', async () => {
  const t = await team();
  const v = await version(t);
  const before = await List.find({ board: t.board.id }).sort({ position: 1 }).lean();
  // Paused after its first card check, just before deleting the old lists.
  const template = pauseNext(List, 'deleteMany');
  const applying = send(applyTemplate(t));
  await template.reached;
  const card = (await addCard(t, String(t.lists[1]._id)).expect(201)).body.data;
  template.release();
  expect((await applying).body).toEqual(HAS_CARDS);
  expect(await orphans()).toEqual([]);
  // The old lists are back exactly as they were, ids included; no template list remains.
  expect(await List.find({ board: t.board.id }).sort({ position: 1 }).lean()).toEqual(before);
  expect(card.card.listId).toBe(String(t.lists[1]._id));
  expect(card.version).toBe(v + 2); // the template had raised it first
  expect(await version(t)).toBe(v + 2);
  expect(await settle(t)).toEqual([['card:created', v + 2]]);
});

test('5. both in the middle at once: the card written, the old lists deleted; whichever order they finish, no card loses its list', async () => {
  const t = await team();
  const before = await List.find({ board: t.board.id }).sort({ position: 1 }).lean();
  // The template checked for cards (none yet) and waits before deleting the old lists.
  const deleting = pauseNext(List, 'deleteMany');
  const applying = send(applyTemplate(t));
  await deleting.reached;
  // The card passes its first list check, is written, and waits.
  const card = pauseNext(ActivityLog, 'insertMany');
  const adding = send(addCard(t, String(t.lists[1]._id)));
  await card.reached;
  // The template deletes the old lists and waits before writing the new ones.
  const inserting = pauseNext(List, 'insertMany');
  deleting.release();
  await inserting.reached;
  expect(await Card.countDocuments()).toBe(1);
  expect(await List.countDocuments({ board: t.board.id })).toBe(0);
  // The template finishes first: it sees the card, and puts the old lists back.
  inserting.release();
  expect((await applying).body).toEqual(HAS_CARDS);
  card.release();
  expect((await adding).status).toBe(201);
  expect(await orphans()).toEqual([]);
  expect(await List.find({ board: t.board.id }).sort({ position: 1 }).lean()).toEqual(before);
  expect((await settle(t)).map(([name]) => name)).toEqual(['card:created']);
});

test('6. the same, with the card finishing first: the card sees its list gone and is undone; the template completes', async () => {
  const t = await team();
  const deleting = pauseNext(List, 'deleteMany');
  const applying = send(applyTemplate(t));
  await deleting.reached;
  const card = pauseNext(ActivityLog, 'insertMany');
  const adding = send(addCard(t, String(t.lists[1]._id)));
  await card.reached;
  const inserting = pauseNext(List, 'insertMany');
  deleting.release();
  await inserting.reached; // old lists deleted, card written, neither finished
  card.release();
  expect((await adding).body).toEqual(LIST_GONE);
  inserting.release();
  expect((await applying).status).toBe(200);
  expect(await orphans()).toEqual([]);
  expect(await Card.countDocuments()).toBe(0);
  expect(await listNames(t)).toEqual(['New', 'Confirmed', 'Fixing', 'Verified']);
  expect((await settle(t)).map(([name]) => name)).toEqual(['list:moved']);
});

test('7. after losing the race, the same request is checked afresh (400 again); a card on a new list works and repeats as usual', async () => {
  const t = await team();
  const card = pauseNext(Counter, 'next');
  const clientMutationId = mid();
  const adding = send(addCard(t, String(t.lists[1]._id), clientMutationId));
  await card.reached;
  await applyTemplate(t).expect(200);
  card.release();
  expect((await adding).status).toBe(400);
  // The failed request kept no repeat record, so sending it again runs again and fails again.
  expect((await addCard(t, String(t.lists[1]._id), clientMutationId).expect(400)).body).toEqual(LIST_GONE);
  const fresh = await List.findOne({ board: t.board.id, name: 'Confirmed' });
  const again = mid();
  const first = (await addCard(t, String(fresh._id), again).expect(201)).body;
  expect((await addCard(t, String(fresh._id), again).expect(201)).body).toEqual(first);
  expect(await Card.countDocuments()).toBe(1);
  expect(await ActivityLog.countDocuments()).toBe(1);
  expect(await orphans()).toEqual([]);
});
