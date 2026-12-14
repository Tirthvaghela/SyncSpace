import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Membership, RefreshTokenSession } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';
import {
  SECRET, connected, createBoard, join, nextEvent, pause, person, serverSocket, signIn, startRealtimeServer, workspaceOf,
} from './helpers.js';

// board:join and board:leave: rooms are joined only after the same access checks as
// GET /api/boards/:id, with the mock's acknowledgements (client/src/mocks/broadcast.js).
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(20_000);

const FORBIDDEN = { error: { status: 403, message: "You don't have permission to open this board." } };
const MISSING = { error: { status: 404, message: 'This board does not exist or was removed.' } };
let passwordHash;
let rt;
beforeAll(async () => { passwordHash = await hashPassword('correct-horse-battery-9'); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  rt = await startRealtimeServer();
});
afterEach(async () => {
  await rt.stop();
  jest.restoreAllMocks();
});

async function team() {
  const [owner, member, viewer] = await Promise.all([person('Tirth', 1, passwordHash), person('Mimansa', 3, passwordHash), person('Priyanka', 4, passwordHash)]);
  const workspace = await workspaceOf(owner, 'team-3', [[member, 'member'], [viewer, 'viewer']]);
  const tokens = { owner: await signIn(owner), member: await signIn(member), viewer: await signIn(viewer) };
  const board = await createBoard(tokens.owner);
  const sockets = {
    owner: await connected(rt.connect({ token: tokens.owner })),
    member: await connected(rt.connect({ token: tokens.member })),
    viewer: await connected(rt.connect({ token: tokens.viewer })),
  };
  return { owner, member, viewer, workspace, tokens, board, sockets };
}
const room = (boardId) => `board:${boardId}`;
const roomsOf = async (client) => [...(await serverSocket(rt.realtime, client)).rooms].sort();
// The session room of a socket's sign-in, which every socket is in (for revoking a sign-in).
const sessionOf = async (client) => `session:${(await serverSocket(rt.realtime, client)).data.identity.family}`;
const probe = (boardId, value) => rt.realtime.io.to(room(boardId)).emit('probe', value);

describe('board:join', () => {
  test("answers { version } with the board's current version and joins its room", async () => {
    const t = await team();
    expect(await join(t.sockets.member, { boardId: t.board.id })).toEqual({ version: 1 });
    expect(await roomsOf(t.sockets.member)).toContain(room(t.board.id));
    const received = nextEvent(t.sockets.member, 'probe');
    probe(t.board.id, 'hello');
    expect(await received).toBe('hello');
  });

  test('reports the version as it is now', async () => {
    const t = await team();
    const lists = (await request(app).get(`/api/boards/${t.board.id}`).set('Authorization', `Bearer ${t.tokens.owner}`)).body.data.lists;
    await request(app).post(`/api/boards/${t.board.id}/cards`).set('Authorization', `Bearer ${t.tokens.owner}`)
      .send({ listId: lists[0].id, title: 'Card', position: 1, clientMutationId: 'm_1' }).expect(201);
    expect(await join(t.sockets.owner, { boardId: t.board.id })).toEqual({ version: 2 });
  });

  test("refuses another workspace's board as not found, and joins nothing", async () => {
    const t = await team();
    const stranger = await person('Stranger', 6, passwordHash);
    await workspaceOf(stranger, 'other');
    const theirs = await createBoard(await signIn(stranger), 'Theirs');
    expect(await join(t.sockets.owner, { boardId: theirs.id })).toEqual(MISSING);
    expect(await roomsOf(t.sockets.owner)).not.toContain(room(theirs.id));
  });

  test('a Viewer may join only a board shared with them', async () => {
    const t = await team();
    expect(await join(t.sockets.viewer, { boardId: t.board.id })).toEqual(FORBIDDEN);
    expect(await roomsOf(t.sockets.viewer)).not.toContain(room(t.board.id));
    await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
    expect(await join(t.sockets.viewer, { boardId: t.board.id })).toEqual({ version: 1 });
  });

  test('someone removed from the workspace is refused', async () => {
    const t = await team();
    await Membership.deleteOne({ user: t.member._id });
    expect(await join(t.sockets.member, { boardId: t.board.id })).toEqual(FORBIDDEN);
  });

  test.each([
    ['no payload', undefined],
    ['an empty payload', {}],
    ['a number', { boardId: 42 }],
    ['an operator', { boardId: { $ne: null } }],
    ['a malformed id', { boardId: 'not-an-id' }],
    ['a room name', { boardId: 'user:000000000000000000000000' }],
    ['an unknown id', { boardId: String(new mongoose.Types.ObjectId()) }],
  ])('treats %s as not found', async (name, payload) => {
    const t = await team();
    expect(await join(t.sockets.owner, payload)).toEqual(MISSING);
    expect(await roomsOf(t.sockets.owner)).toEqual([t.sockets.owner.id, `user:${t.owner._id}`, await sessionOf(t.sockets.owner)].sort());
  });

  test('ignores user ids and room names in the payload: a socket only ever joins its own rooms', async () => {
    const t = await team();
    await join(t.sockets.member, { boardId: t.board.id, userId: String(t.owner._id), room: `user:${t.owner._id}` });
    expect(await roomsOf(t.sockets.member)).toEqual([t.sockets.member.id, room(t.board.id), `user:${t.member._id}`, await sessionOf(t.sockets.member)].sort());
  });

  test('joins without an acknowledgement callback, as a bare emit', async () => {
    const t = await team();
    t.sockets.member.emit('board:join', { boardId: t.board.id });
    await pause(300);
    expect(await roomsOf(t.sockets.member)).toContain(room(t.board.id));
  });

  test('checks the sign-in again on every join: an ended one is disconnected', async () => {
    const t = await team();
    await RefreshTokenSession.updateMany({ user: t.member._id }, { revokedAt: new Date() });
    const gone = new Promise((resolve) => { t.sockets.member.once('disconnect', resolve); });
    t.sockets.member.emit('board:join', { boardId: t.board.id });
    expect(await gone).toBe('io server disconnect');
  });

  test('an unexpected failure is not a refusal: the client keeps the board and retries', async () => {
    const t = await team();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(Board, 'findOne').mockRejectedValueOnce(new Error('connection reset'));
    expect(await join(t.sockets.owner, { boardId: t.board.id })).toEqual({ error: { status: 500, message: 'Could not join the board. Try again.' } });
  });
});

describe('board:leave, disconnects and user rooms', () => {
  test('leaving stops delivery from that room, and only for that socket', async () => {
    const t = await team();
    await join(t.sockets.owner, { boardId: t.board.id });
    await join(t.sockets.member, { boardId: t.board.id });
    t.sockets.member.emit('board:leave', { boardId: t.board.id });
    await pause(200);
    const toMember = nextEvent(t.sockets.member, 'probe', 600);
    const toOwner = nextEvent(t.sockets.owner, 'probe', 600);
    probe(t.board.id, 'after leave');
    expect(await toMember).toBeUndefined();
    expect(await toOwner).toBe('after leave');
  });

  test('leave ignores malformed payloads and boards the socket is not in', async () => {
    const t = await team();
    await join(t.sockets.owner, { boardId: t.board.id });
    for (const payload of [undefined, {}, { boardId: 5 }, { boardId: `user:${t.owner._id}` }, { boardId: String(new mongoose.Types.ObjectId()) }]) {
      t.sockets.owner.emit('board:leave', payload);
    }
    await pause(200);
    expect(await roomsOf(t.sockets.owner)).toEqual([t.sockets.owner.id, room(t.board.id), `user:${t.owner._id}`, await sessionOf(t.sockets.owner)].sort());
  });

  test('a disconnect removes the socket from every room, and a new connection can join again', async () => {
    const t = await team();
    await join(t.sockets.member, { boardId: t.board.id });
    t.sockets.member.disconnect();
    await pause(150);
    expect(await rt.realtime.io.in(room(t.board.id)).fetchSockets()).toHaveLength(0);
    expect(await rt.realtime.io.in(`user:${t.member._id}`).fetchSockets()).toHaveLength(0);
    const again = await connected(rt.connect({ token: t.tokens.member }));
    expect(await join(again, { boardId: t.board.id })).toEqual({ version: 1 });
  });

  test('a user room reaches only that person, on every connection they have', async () => {
    const t = await team();
    const secondTab = await connected(rt.connect({ token: t.tokens.member }));
    const toMember = [nextEvent(t.sockets.member, 'probe'), nextEvent(secondTab, 'probe')];
    const toOwner = nextEvent(t.sockets.owner, 'probe', 600);
    rt.realtime.io.to(`user:${t.member._id}`).emit('probe', 'for Mimansa');
    expect(await Promise.all(toMember)).toEqual(['for Mimansa', 'for Mimansa']);
    expect(await toOwner).toBeUndefined();
  });
});
