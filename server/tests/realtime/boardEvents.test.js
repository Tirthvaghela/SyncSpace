import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, List, Membership, MutationRecord } from '../../src/models/index.js';
import { publishBoard } from '../../src/realtime/publish.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';
import {
  SECRET, connected, createBoard, join, pause, person, signIn, startRealtimeServer, workspaceOf,
} from './helpers.js';

// Board events after successful HTTP changes, as the frontend mock sends them
// (client/src/mocks/handlers/boards.js and shared.js, publish). Standalone database: failures
// are undone by hand; boardEventsTransactions.test.js covers transactions.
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

// Everything a socket receives, in order.
function record(client) {
  const events = [];
  client.onAny((name, payload) => events.push({ name, payload }));
  return events;
}
async function until(events, count, ms = 3000) {
  const start = Date.now();
  while (events.length < count && Date.now() - start < ms) await pause(20);
  return events;
}
const quiet = async (events, ms = 600) => { await pause(ms); return events; };

async function team() {
  const [owner, member, viewer] = await Promise.all([person('Tirth', 1, passwordHash), person('Mimansa', 3, passwordHash), person('Priyanka', 4, passwordHash)]);
  const workspace = await workspaceOf(owner, 'team-3', [[member, 'member'], [viewer, 'viewer']]);
  const tokens = { owner: await signIn(owner), member: await signIn(member), viewer: await signIn(viewer) };
  const board = await createBoard(tokens.owner);
  const lists = Object.fromEntries((await http(tokens.owner).get(`/api/boards/${board.id}`)).body.data.lists.map((l) => [l.name, l.id]));
  const sockets = {
    owner: await connected(rt.connect({ token: tokens.owner })),
    member: await connected(rt.connect({ token: tokens.member })),
    viewer: await connected(rt.connect({ token: tokens.viewer })),
  };
  await join(sockets.owner, { boardId: board.id });
  await join(sockets.member, { boardId: board.id });
  const seen = { owner: record(sockets.owner), member: record(sockets.member), viewer: record(sockets.viewer) };
  return { owner, member, viewer, workspace, tokens, board, lists, sockets, seen };
}
function http(token) {
  const call = (method) => (path) => request(app)[method](path).set('Authorization', `Bearer ${token}`);
  return { get: call('get'), post: call('post'), patch: call('patch'), delete: call('delete') };
}
const addCard = (t, title = 'Card', clientMutationId = mid(), listName = 'To do') => http(t.tokens.owner).post(`/api/boards/${t.board.id}/cards`)
  .send({ listId: t.lists[listName], title, position: 1, clientMutationId });
const versionOf = async (id) => (await Board.findById(id)).version;
const common = (t, user, version, clientMutationId) => ({ boardId: t.board.id, version, actorId: String(user._id), ...(clientMutationId && { clientMutationId }) });

describe('card events', () => {
  test('card:created carries the full card view, to the sender and to other members of the board', async () => {
    const t = await team();
    const id = mid();
    const response = await addCard(t, 'Write tests', id).expect(201);
    const [toOwner] = await until(t.seen.owner, 1);
    const [toMember] = await until(t.seen.member, 1);
    expect(toOwner).toEqual({ name: 'card:created', payload: { ...common(t, t.owner, 2, id), card: response.body.data.card } });
    expect(toMember).toEqual(toOwner);
    expect(response.body.data.version).toBe(2);
  });

  test('card:updated carries the card and the old value of every field sent, by frontend names', async () => {
    const t = await team();
    const card = (await addCard(t).expect(201)).body.data.card;
    await until(t.seen.member, 1);
    const id = mid();
    const changes = {
      title: 'Renamed', priority: 'high', dueDate: '2026-12-31', labels: ['ui'], description: '<p>x</p>',
      assigneeIds: [String(t.member._id)], checklist: [{ id: 'k_1', text: 'Step', done: false }],
    };
    const response = await http(t.tokens.member).patch(`/api/cards/${card.id}`).send({ changes, clientMutationId: id }).expect(200);
    const [, event] = await until(t.seen.owner, 2);
    expect(event).toEqual({
      name: 'card:updated',
      payload: {
        ...common(t, t.member, 3, id),
        card: response.body.data.card,
        previous: { title: 'Card', priority: 'medium', dueDate: null, labels: [], description: '', assigneeIds: [String(t.owner._id)], checklist: [] },
      },
    });
    expect(event.payload.previous.assigneeIds.every((a) => typeof a === 'string')).toBe(true);
  });

  test('previous includes a field sent with its current value, as the mock does', async () => {
    const t = await team();
    const card = (await addCard(t).expect(201)).body.data.card;
    await http(t.tokens.owner).patch(`/api/cards/${card.id}`).send({ changes: { priority: 'medium', title: 'New' }, clientMutationId: mid() }).expect(200);
    const [, event] = await until(t.seen.member, 2);
    expect(event.payload.previous).toEqual({ priority: 'medium', title: 'Card' });
  });

  test('previous holds exactly the fields sent, nothing more', async () => {
    const t = await team();
    const card = (await addCard(t).expect(201)).body.data.card;
    await http(t.tokens.owner).patch(`/api/cards/${card.id}`).send({ changes: { labels: ['ui'] }, clientMutationId: mid() }).expect(200);
    const [, event] = await until(t.seen.member, 2);
    expect(event.payload.previous).toEqual({ labels: [] });
  });

  test('card:moved carries the card and the list it came from', async () => {
    const t = await team();
    const card = (await addCard(t).expect(201)).body.data.card;
    const id = mid();
    const response = await http(t.tokens.owner).patch(`/api/cards/${card.id}/move`).send({ listId: t.lists.Done, position: 3, clientMutationId: id }).expect(200);
    const events = await quiet(await until(t.seen.member, 2));
    expect(events.map((e) => e.name)).toEqual(['card:created', 'card:moved']);
    expect(events[1].payload).toEqual({ ...common(t, t.owner, 3, id), card: response.body.data.card, fromListId: t.lists['To do'] });
    expect(events[1].payload.card).toMatchObject({ listId: t.lists.Done, position: 3, done: true });
  });

  test('card:deleted carries the display id', async () => {
    const t = await team();
    const card = (await addCard(t).expect(201)).body.data.card;
    const id = mid();
    await http(t.tokens.member).delete(`/api/cards/${card.id}`).send({ clientMutationId: id }).expect(200);
    const [, event] = await until(t.seen.owner, 2);
    expect(event).toEqual({ name: 'card:deleted', payload: { ...common(t, t.member, 3, id), cardId: card.id } });
  });
});

describe('renumbering on a move', () => {
  test('a move that renumbers the list sends two card:moved events with consecutive versions', async () => {
    const t = await team();
    const a = (await addCard(t, 'A').expect(201)).body.data.card;
    const b = (await addCard(t, 'B').expect(201)).body.data.card; // positions 1 and 2
    const id = mid();
    const response = await http(t.tokens.owner).patch(`/api/cards/${b.id}/move`).send({ listId: t.lists['To do'], position: 1, clientMutationId: id }).expect(200);
    const events = await quiet(await until(t.seen.member, 4));
    const [move, renumber] = events.slice(2);
    expect(move.name).toBe('card:moved');
    // The move as made, before renumbering: the requested position, and the time it was made
    // (renumbering then updates the stored card again).
    expect(move.payload).toEqual({
      ...common(t, t.owner, 4, id), fromListId: t.lists['To do'],
      card: { ...response.body.data.card, position: 1, updatedAt: expect.any(String) },
    });
    expect(Date.parse(move.payload.card.updatedAt)).toBeLessThanOrEqual(Date.parse(response.body.data.card.updatedAt));
    // Ties go by id (TND-1 before TND-2), then 1, 2, ...
    expect(renumber).toEqual({ name: 'card:moved', payload: { boardId: t.board.id, version: 5, actorId: String(t.owner._id), rebalanced: [{ id: a.id, position: 1 }, { id: b.id, position: 2 }] } });
    expect(Object.hasOwn(renumber.payload, 'clientMutationId')).toBe(false); // so the sender applies it
    expect(response.body.data.version).toBe(5);
    expect(await versionOf(t.board.id)).toBe(5);
    expect(t.seen.owner.slice(2)).toEqual(events.slice(2)); // the sender gets both, in order
  });
});

describe('template events', () => {
  test('applying a template sends list:moved { reload: true }', async () => {
    const t = await team();
    const empty = await createBoard(t.tokens.owner, 'Empty');
    await join(t.sockets.member, { boardId: empty.id });
    await http(t.tokens.owner).post(`/api/boards/${empty.id}/template`).send({ template: 'bugs' }).expect(200);
    const [event] = await until(t.seen.member, 1);
    expect(event).toEqual({ name: 'list:moved', payload: { boardId: empty.id, version: 2, actorId: String(t.owner._id), reload: true } });
  });

  test('a refused or failed template application sends nothing', async () => {
    const t = await team();
    await addCard(t).expect(201);
    await until(t.seen.member, 1);
    await http(t.tokens.owner).post(`/api/boards/${t.board.id}/template`).send({ template: 'bugs' }).expect(409);
    const empty = await createBoard(t.tokens.owner, 'Empty');
    await join(t.sockets.member, { boardId: empty.id });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(List, 'insertMany').mockRejectedValueOnce(new Error('disk full'));
    await http(t.tokens.owner).post(`/api/boards/${empty.id}/template`).send({ template: 'bugs' }).expect(500);
    expect((await quiet(t.seen.member)).map((e) => e.name)).toEqual(['card:created']);
  });

  test('applying again is a new change (the frontend sends no mutation id here), with a new version', async () => {
    const t = await team();
    const empty = await createBoard(t.tokens.owner, 'Empty');
    await join(t.sockets.member, { boardId: empty.id });
    await http(t.tokens.owner).post(`/api/boards/${empty.id}/template`).send({ template: 'bugs' }).expect(200);
    await http(t.tokens.owner).post(`/api/boards/${empty.id}/template`).send({ template: 'bugs' }).expect(200);
    const events = await quiet(await until(t.seen.member, 2));
    expect(events.map((e) => [e.name, e.payload.version])).toEqual([['list:moved', 2], ['list:moved', 3]]);
  });
});

describe('only committed, first-time changes are sent', () => {
  test('a repeated clientMutationId sends nothing again, even when the copies arrive together', async () => {
    const t = await team();
    const id = mid();
    await addCard(t, 'Once', id).expect(201);
    await addCard(t, 'Once', id).expect(201);
    await Promise.all([1, 2, 3].map(() => addCard(t, 'Twice', 'm_same')));
    const events = await quiet(await until(t.seen.member, 2));
    expect(events.map((e) => [e.name, e.payload.clientMutationId])).toEqual([['card:created', id], ['card:created', 'm_same']]);
  });

  test('a repeated delete after the card is gone sends nothing again', async () => {
    const t = await team();
    const card = (await addCard(t).expect(201)).body.data.card;
    const body = { clientMutationId: mid() };
    await http(t.tokens.owner).delete(`/api/cards/${card.id}`).send(body).expect(200);
    await http(t.tokens.owner).delete(`/api/cards/${card.id}`).send(body).expect(200);
    expect((await quiet(await until(t.seen.member, 2))).map((e) => e.name)).toEqual(['card:created', 'card:deleted']);
  });

  test('refused changes send nothing', async () => {
    const t = await team();
    const card = (await addCard(t).expect(201)).body.data.card;
    await http(t.tokens.owner).patch(`/api/cards/${card.id}`).send({ changes: { title: '' }, clientMutationId: mid() }).expect(400);
    await http(t.tokens.viewer).patch(`/api/cards/${card.id}`).send({ changes: { title: 'x' }, clientMutationId: mid() }).expect(403);
    await http(t.tokens.owner).patch(`/api/cards/${card.id}/move`).send({ listId: 'list_unknown', position: 1, clientMutationId: mid() }).expect(400);
    await http(t.tokens.owner).delete('/api/cards/TND-999').send({ clientMutationId: mid() }).expect(404);
    expect((await quiet(t.seen.member)).map((e) => e.name)).toEqual(['card:created']);
  });

  test.each([
    ['add', (t) => addCard(t)],
    ['edit', (t, card) => http(t.tokens.owner).patch(`/api/cards/${card.id}`).send({ changes: { title: 'x' }, clientMutationId: mid() })],
    ['move', (t, card) => http(t.tokens.owner).patch(`/api/cards/${card.id}/move`).send({ listId: t.lists['To do'], position: 1, clientMutationId: mid() })],
    ['delete', (t, card) => http(t.tokens.owner).delete(`/api/cards/${card.id}`).send({ clientMutationId: mid() })],
  ])('a %s that fails after writing (undone by hand) sends nothing', async (name, send) => {
    const t = await team();
    const card = (await addCard(t, 'Existing').expect(201)).body.data.card;
    await until(t.seen.member, 1);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(MutationRecord, 'updateOne').mockResolvedValueOnce({ modifiedCount: 0 });
    expect((await send(t, card)).status).toBe(500);
    expect((await quiet(t.seen.member)).map((e) => e.name)).toEqual(['card:created']);
  });

  test('an event arrives only after its change can be read from the database', async () => {
    const t = await team();
    const states = [];
    t.sockets.member.on('card:created', async ({ card }) => { states.push(['created', Boolean(await Card.exists({ displayId: card.id }))]); });
    t.sockets.member.on('card:deleted', async ({ cardId }) => { states.push(['deleted', Boolean(await Card.exists({ displayId: cardId }))]); });
    const card = (await addCard(t).expect(201)).body.data.card;
    await until(states, 1);
    await http(t.tokens.owner).delete(`/api/cards/${card.id}`).send({ clientMutationId: mid() }).expect(200);
    await until(states, 2);
    expect(states).toEqual([['created', true], ['deleted', false]]);
  });

  test('versions only go up: after a failed change, the next event has a higher version than every earlier one', async () => {
    const t = await team();
    await addCard(t, 'A').expect(201);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(MutationRecord, 'updateOne').mockResolvedValueOnce({ modifiedCount: 0 });
    await addCard(t, 'Fails').expect(500);
    await addCard(t, 'B').expect(201);
    const versions = (await quiet(await until(t.seen.member, 2))).map((e) => e.payload.version);
    expect(versions).toEqual([2, 4]); // 3 was taken by the failed change and is never handed out again
  });

  test('a failure while publishing never fails the HTTP request', async () => {
    const t = await team();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(Membership, 'find').mockRejectedValueOnce(new Error('connection reset'));
    await addCard(t).expect(201);
    await pause(300);
    expect(console.error).toHaveBeenCalledWith('Could not publish board events: connection reset');
    expect(await Card.countDocuments()).toBe(1);
  });

  test('without Socket.io attached, changes work and publishing does nothing', async () => {
    const t = await team();
    await rt.realtime.close();
    const used = jest.spyOn(rt.realtime.io, 'in');
    await addCard(t).expect(201);
    await expect(publishBoard(t.board.id, [{ name: 'card:created', payload: {} }])).resolves.toBeUndefined();
    expect(used).not.toHaveBeenCalled(); // the closed server is no longer used at all
  });
});

describe('who receives board events', () => {
  test('a Viewer receives them only for a board shared with them', async () => {
    const t = await team();
    expect(await join(t.sockets.viewer, { boardId: t.board.id })).toMatchObject({ error: { status: 403 } });
    await addCard(t, 'Hidden').expect(201);
    await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
    expect(await join(t.sockets.viewer, { boardId: t.board.id })).toEqual({ version: 2 });
    await addCard(t, 'Shared').expect(201);
    const events = await quiet(await until(t.seen.viewer, 1));
    expect(events.map((e) => e.payload.card.title)).toEqual(['Shared']);
  });

  test('a Viewer whose sharing ends stops receiving, and leaves the room', async () => {
    const t = await team();
    await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
    await join(t.sockets.viewer, { boardId: t.board.id });
    await addCard(t, 'Before').expect(201);
    await until(t.seen.viewer, 1);
    await Board.updateOne({ _id: t.board.id }, { viewers: [] });
    await addCard(t, 'After').expect(201);
    expect((await quiet(t.seen.viewer)).map((e) => e.payload.card.title)).toEqual(['Before']);
    expect(await rt.realtime.io.in(`board:${t.board.id}`).fetchSockets()).toHaveLength(2); // owner and member only
  });

  test('a member removed from the workspace stops receiving', async () => {
    const t = await team();
    await Membership.deleteOne({ user: t.member._id });
    await addCard(t).expect(201);
    expect(await quiet(t.seen.member)).toEqual([]);
    expect((await until(t.seen.owner, 1)).map((e) => e.name)).toEqual(['card:created']);
  });

  test('a member whose active workspace changed stops receiving', async () => {
    const t = await team();
    const other = await workspaceOf(t.member, 'side'); // makes "side" the member's active workspace
    expect(other).toBeDefined();
    await addCard(t).expect(201);
    expect(await quiet(t.seen.member)).toEqual([]);
  });

  test("events never cross workspaces, and people not in the room get nothing", async () => {
    const t = await team();
    const stranger = await person('Stranger', 6, passwordHash);
    await workspaceOf(stranger, 'other');
    const strangerToken = await signIn(stranger);
    const theirBoard = await createBoard(strangerToken, 'Theirs');
    const strangerSocket = await connected(rt.connect({ token: strangerToken }));
    await join(strangerSocket, { boardId: theirBoard.id });
    const strangerSeen = record(strangerSocket);
    const theirLists = (await http(strangerToken).get(`/api/boards/${theirBoard.id}`)).body.data.lists;
    await addCard(t, 'Ours').expect(201);
    await http(strangerToken).post(`/api/boards/${theirBoard.id}/cards`).send({ listId: theirLists[0].id, title: 'Theirs', position: 1, clientMutationId: mid() }).expect(201);
    expect((await quiet(await until(strangerSeen, 1))).map((e) => e.payload.card.title)).toEqual(['Theirs']);
    expect((await quiet(t.seen.member)).map((e) => e.payload.card.title)).toEqual(['Ours']);
    // The member's other board, which they have not joined, sends them nothing either.
    expect(t.seen.viewer).toEqual([]);
  });

  test('a socket that left the board receives nothing more from it', async () => {
    const t = await team();
    t.sockets.member.emit('board:leave', { boardId: t.board.id });
    await pause(150);
    await addCard(t).expect(201);
    expect(await quiet(t.seen.member)).toEqual([]);
    expect((await until(t.seen.owner, 1)).map((e) => e.name)).toEqual(['card:created']);
  });
});
