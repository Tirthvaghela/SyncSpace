import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, List } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { supportsTransactions } from '../../src/services/workspaceService.js';
import { useTestDatabase } from '../setup/database.js';
import {
  SECRET, connected, createBoard, join, pause, person, signIn, startRealtimeServer, workspaceOf,
} from '../realtime/helpers.js';

// Applying a template (POST /api/boards/:id/template) while another request adds a list
// (POST /api/boards/:id/lists), on a standalone server, where a failed template is undone by
// hand. The undo must remove only the lists the template wrote and put the old ones back,
// never touching a list someone else added meanwhile; and no two lists may share a position.
// Interleavings are forced with barriers on database calls, not with timing.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

const HIDDEN = { success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) };

let passwordHash;
let rt;
let errors;
let seq = 0;
const mid = () => { seq += 1; return `m_undo_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword('correct-horse-battery-9'); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  errors = jest.spyOn(console, 'error').mockImplementation(() => {});
  rt = await startRealtimeServer();
});
afterEach(async () => {
  await rt.stop();
  jest.restoreAllMocks();
});

// The next call of target[method] waits for release(); `reached` resolves when it is called.
// With `fail`, the call writes `fail` of its documents and then throws, like a dropped connection.
function pauseNext(target, method, { fail } = {}) {
  const original = target[method].bind(target);
  let release;
  let arrive;
  const gate = new Promise((resolve) => { release = resolve; });
  const reached = new Promise((resolve) => { arrive = resolve; });
  jest.spyOn(target, method).mockImplementationOnce(async (docs, ...rest) => {
    arrive();
    await gate;
    if (fail === undefined) return original(docs, ...rest);
    if (fail > 0) await original(docs.slice(0, fail), ...rest);
    throw new Error('connection reset at 10.0.0.5');
  });
  return { reached, release };
}

async function team() {
  const [owner, member] = await Promise.all([person('Tirth', 1, passwordHash), person('Mimansa', 2, passwordHash)]);
  await workspaceOf(owner, 'team-3', [[member, 'member']]);
  const tokens = { owner: await signIn(owner), member: await signIn(member) };
  const board = await createBoard(tokens.owner); // sprint: 5 lists at positions 1 to 5, no cards
  const socket = await connected(rt.connect({ token: tokens.owner }));
  await join(socket, { boardId: board.id });
  const events = [];
  socket.onAny((name, payload) => events.push({ name, payload }));
  const before = await lists({ board });
  return { tokens, board, before, events };
}
const send = (call) => call.then((response) => response); // supertest sends only once awaited
const applyTemplate = (t, template = 'bugs') => request(app).post(`/api/boards/${t.board.id}/template`)
  .set('Authorization', `Bearer ${t.tokens.owner}`).send({ template });
const addList = (t, body) => request(app).post(`/api/boards/${t.board.id}/lists`)
  .set('Authorization', `Bearer ${t.tokens.member}`).send(body);
const addCard = (t, listId) => request(app).post(`/api/boards/${t.board.id}/cards`)
  .set('Authorization', `Bearer ${t.tokens.member}`).send({ listId, title: 'Card', position: 1, clientMutationId: mid() });
async function lists(t) { return List.find({ board: t.board.id }).sort({ position: 1, _id: 1 }).lean(); }
const version = async (t) => (await Board.findById(t.board.id)).version;
const names = async (t) => (await lists(t)).map((l) => l.name);
const eventsOf = async (t) => { await pause(400); return t.events.map((e) => [e.name, e.payload.version]); };
const distinctPositions = async (t) => {
  const positions = (await lists(t)).map((l) => l.position);
  return new Set(positions).size === positions.length;
};
async function orphans() {
  const all = new Map((await List.find({}, { board: 1 }).lean()).map((l) => [String(l._id), String(l.board)]));
  return (await Card.find({}, { list: 1, board: 1 }).lean()).filter((c) => all.get(String(c.list)) !== String(c.board));
}

test('this file runs without transactions', async () => {
  expect(await supportsTransactions()).toBe(false);
});

test('a template on its own replaces the lists: new ids, positions 1 to 4, one version, one event', async () => {
  const t = await team();
  const v = await version(t);
  await applyTemplate(t).expect(200);
  const after = await lists(t);
  expect(after.map((l) => [l.name, l.position])).toEqual([['New', 1], ['Confirmed', 2], ['Fixing', 3], ['Verified', 4]]);
  expect(after.some((l) => t.before.some((b) => String(b._id) === String(l._id)))).toBe(false);
  expect(await version(t)).toBe(v + 1);
  expect(await eventsOf(t)).toEqual([['list:moved', v + 1]]);
});

test('a template that fails half way removes what it wrote and puts the old lists back exactly', async () => {
  const t = await team();
  const v = await version(t);
  const write = pauseNext(List, 'insertMany', { fail: 2 });
  const applying = send(applyTemplate(t));
  await write.reached;
  write.release();
  expect((await applying).body).toEqual(HIDDEN);
  expect(await lists(t)).toEqual(t.before); // ids, names, positions, stages
  expect(await version(t)).toBe(v + 1); // raised, never lowered
  expect(await eventsOf(t)).toEqual([]);
});

test('a list added while the template runs survives the template\'s undo, with its own id, name and position', async () => {
  const t = await team();
  const v = await version(t);
  // The template has deleted the old lists and is about to write its own, which will fail.
  const write = pauseNext(List, 'insertMany', { fail: 2 });
  const applying = send(applyTemplate(t));
  await write.reached;
  expect(await List.countDocuments({ board: t.board.id })).toBe(0);
  const added = (await addList(t, { id: 'list_concurrent', name: 'Blocked', clientMutationId: mid() }).expect(200)).body.data;
  write.release();
  expect((await applying).body).toEqual(HIDDEN);

  const after = await lists(t);
  expect(after.filter((l) => l.clientId !== 'list_concurrent')).toEqual(t.before);
  const kept = after.find((l) => l.clientId === 'list_concurrent');
  expect(kept).toMatchObject({ name: 'Blocked', position: added.list.position, archived: false });
  // Placed after every old list, although none existed when it was added: no shared position.
  expect(added.list.position).toBe(6);
  expect(await distinctPositions(t)).toBe(true);
  expect(added.version).toBe(v + 2); // the template had raised it first
  expect(await version(t)).toBe(v + 2);
  expect(await eventsOf(t)).toEqual([['list:created', v + 2]]);
});

test('a list added while a template succeeds stays too, after the template\'s lists', async () => {
  const t = await team();
  const v = await version(t);
  const write = pauseNext(List, 'insertMany');
  const applying = send(applyTemplate(t));
  await write.reached;
  await addList(t, { id: 'list_concurrent', name: 'Blocked', clientMutationId: mid() }).expect(200);
  write.release();
  expect((await applying).status).toBe(200);
  expect((await lists(t)).map((l) => [l.name, l.position])).toEqual([['New', 1], ['Confirmed', 2], ['Fixing', 3], ['Verified', 4], ['Blocked', 6]]);
  expect(await distinctPositions(t)).toBe(true);
  expect(await eventsOf(t)).toEqual([['list:created', v + 2], ['list:moved', v + 1]]);
});

test('a list and a card on it added while the template runs: the template sees the card, is undone, and both stay', async () => {
  const t = await team();
  const write = pauseNext(List, 'insertMany');
  const applying = send(applyTemplate(t));
  await write.reached;
  const added = (await addList(t, { id: 'list_with_card', name: 'Blocked', clientMutationId: mid() }).expect(200)).body.data;
  const card = (await addCard(t, added.list.id).expect(201)).body.data.card;
  write.release();
  expect((await applying).body).toEqual({ success: false, message: 'This board already has cards.' });
  const after = await lists(t);
  expect(after.filter((l) => l.clientId !== 'list_with_card')).toEqual(t.before);
  expect(after.find((l) => l.clientId === 'list_with_card')).toBeDefined();
  expect(card.listId).toBe('list_with_card');
  expect(await orphans()).toEqual([]);
  expect(await distinctPositions(t)).toBe(true);
  expect((await eventsOf(t)).map(([name]) => name)).toEqual(['list:created', 'card:created']);
});

test('after the race, a repeated list request gets its first answer and a retried template works as usual', async () => {
  const t = await team();
  const write = pauseNext(List, 'insertMany', { fail: 0 });
  const applying = send(applyTemplate(t));
  await write.reached;
  const body = { id: 'list_repeat', name: 'Blocked', clientMutationId: mid() };
  const first = (await addList(t, body).expect(200)).body;
  write.release();
  expect((await applying).status).toBe(500);
  expect((await addList(t, body).expect(200)).body).toEqual(first);
  expect(await List.countDocuments({ clientId: 'list_repeat' })).toBe(1);
  // A template applied afterwards replaces every list of the board, this one included, as always.
  await applyTemplate(t).expect(200);
  expect(await names(t)).toEqual(['New', 'Confirmed', 'Fixing', 'Verified']);
  expect(await distinctPositions(t)).toBe(true);
});

test('an undo that itself fails is not hidden: the request fails and the failure is logged', async () => {
  const t = await team();
  const original = List.deleteMany.bind(List);
  jest.spyOn(List, 'deleteMany')
    .mockImplementationOnce(original) // the template deleting the old lists
    .mockRejectedValueOnce(new Error('second failure')); // the undo removing its own lists
  jest.spyOn(List, 'insertMany').mockRejectedValueOnce(new Error('first failure'));
  expect((await applyTemplate(t)).body).toEqual(HIDDEN);
  expect(errors.mock.calls.map((a) => String(a[0]?.message ?? a[0]))).toContain('Could not undo a failed card write: second failure');
});
