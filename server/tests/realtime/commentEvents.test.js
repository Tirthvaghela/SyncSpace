import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Membership, Notification } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';
import {
  SECRET, connected, createBoard, join, pause, person, signIn, startRealtimeServer, workspaceOf,
} from './helpers.js';

// comment:created, comment:updated and comment:deleted after the comment routes, as the mock
// sends them (client/src/mocks/handlers/boards.js, publish(ctx, board, 'comment:…', { comment }))
// and the frontend applies them (client/src/services/realtime/connection.js, putComment and
// dropComment); and notification:new for mentions and assignees. Standalone database.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

let passwordHash;
let rt;
let seq = 0;
const mid = () => { seq += 1; return `m_${seq}`; };
const cid = () => { seq += 1; return `c_ev_${seq}`; };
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

function record(client) {
  const events = [];
  client.onAny((name, payload) => events.push({ name, payload }));
  return events;
}
const named = (events, name) => events.filter((e) => e.name === name);
async function until(events, name, count, ms = 3000) {
  const start = Date.now();
  while (named(events, name).length < count && Date.now() - start < ms) await pause(20);
  return named(events, name);
}
const settle = () => pause(600);
const authed = (call, token) => call.set('Authorization', `Bearer ${token}`);
const api = {
  create: (token, cardId, body) => authed(request(app).post(`/api/cards/${cardId}/comments`), token).send(body),
  edit: (token, id, body) => authed(request(app).patch(`/api/comments/${id}`), token).send(body),
  remove: (token, id, body) => authed(request(app).delete(`/api/comments/${id}`), token).send(body),
  react: (token, id, body) => authed(request(app).put(`/api/comments/${id}/reactions`), token).send(body),
};

// Owner, member and a Viewer, each connected; owner and member in the board room. The card was
// added by the owner, so the owner is its only assignee.
async function team() {
  const [owner, member, viewer] = await Promise.all([person('Tirth', 1, passwordHash), person('Mimansa', 3, passwordHash), person('Priyanka', 4, passwordHash)]);
  const workspace = await workspaceOf(owner, 'team-3', [[member, 'member'], [viewer, 'viewer']]);
  const tokens = { owner: await signIn(owner), member: await signIn(member), viewer: await signIn(viewer) };
  const board = await createBoard(tokens.owner);
  const { lists } = (await authed(request(app).get(`/api/boards/${board.id}`), tokens.owner).expect(200)).body.data;
  const { card } = (await authed(request(app).post(`/api/boards/${board.id}/cards`), tokens.owner)
    .send({ listId: lists[1].id, title: 'Card', position: 1, clientMutationId: mid() }).expect(201)).body.data;
  const sockets = {
    owner: await connected(rt.connect({ token: tokens.owner })),
    member: await connected(rt.connect({ token: tokens.member })),
    viewer: await connected(rt.connect({ token: tokens.viewer })),
  };
  await join(sockets.owner, { boardId: board.id });
  await join(sockets.member, { boardId: board.id });
  const seen = { owner: record(sockets.owner), member: record(sockets.member), viewer: record(sockets.viewer) };
  return { owner, member, viewer, workspace, tokens, board, card, sockets, seen };
}
const event = (t, user, clientMutationId, version, comment) => ({ boardId: t.board.id, version, actorId: String(user._id), clientMutationId, comment });

describe('comment:created', () => {
  test('carries { boardId, version, actorId, clientMutationId, comment }, the comment as in the response, to everyone in the room', async () => {
    const t = await team();
    const sent = { id: cid(), text: 'Hello', reply: false, clientMutationId: mid() };
    const { comment, version } = (await api.create(t.tokens.member, t.card.id, sent).expect(200)).body.data;
    const expected = event(t, t.member, sent.clientMutationId, version, comment);
    expect((await until(t.seen.member, 'comment:created', 1))[0].payload).toEqual(expected);
    expect((await until(t.seen.owner, 'comment:created', 1))[0].payload).toEqual(expected);
    await settle();
    // The owner is the card's assignee, so is told about the comment too; the Viewer hears nothing.
    expect(t.seen.member.map((e) => e.name)).toEqual(['comment:created']);
    expect(t.seen.owner.map((e) => e.name).sort()).toEqual(['comment:created', 'notification:new']);
    expect(t.seen.viewer).toEqual([]);
  });

  test('a Viewer the board is shared with may join and receives comment events; one it is not shared with cannot join', async () => {
    const t = await team();
    expect((await join(t.sockets.viewer, { boardId: t.board.id })).error.status).toBe(403);
    await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
    expect(await join(t.sockets.viewer, { boardId: t.board.id })).toEqual({ version: expect.any(Number) });
    const sent = { id: cid(), text: 'For everyone', reply: false, clientMutationId: mid() };
    const { comment } = (await api.create(t.tokens.member, t.card.id, sent).expect(200)).body.data;
    expect((await until(t.seen.viewer, 'comment:created', 1))[0].payload.comment).toEqual(comment);
  });

  test('someone removed from the workspace after joining no longer receives them', async () => {
    const t = await team();
    await Membership.deleteOne({ user: t.member._id });
    await api.create(t.tokens.owner, t.card.id, { id: cid(), text: 'After', clientMutationId: mid() }).expect(200);
    await until(t.seen.owner, 'comment:created', 1);
    await settle();
    expect(named(t.seen.member, 'comment:created')).toEqual([]);
  });

  test('a mention reaches only the mentioned person, as notification:new in the inbox shape', async () => {
    const t = await team();
    const sent = { id: cid(), text: '@Mimansa please look', clientMutationId: mid() };
    await api.create(t.tokens.owner, t.card.id, sent).expect(200);
    const [note] = await until(t.seen.member, 'notification:new', 1);
    const inbox = (await authed(request(app).get('/api/notifications'), t.tokens.member).expect(200)).body.data;
    expect(note.payload).toEqual(inbox[0]);
    expect(note.payload).toEqual({
      id: expect.any(String), userId: String(t.member._id), type: 'mention', actorId: String(t.owner._id), boardId: t.board.id,
      cardId: t.card.id, text: 'mentioned you in', quote: '@Mimansa please look', createdAt: expect.any(String), read: false,
    });
    await settle();
    expect(named(t.seen.owner, 'notification:new')).toEqual([]); // the author, though assigned
    expect(named(t.seen.viewer, 'notification:new')).toEqual([]);
  });

  test('an assignee who was not mentioned receives "commented on"; nothing when that preference is off', async () => {
    const t = await team();
    await api.create(t.tokens.member, t.card.id, { id: cid(), text: 'Done?', clientMutationId: mid() }).expect(200);
    const [note] = await until(t.seen.owner, 'notification:new', 1);
    expect([note.payload.type, note.payload.text, note.payload.actorId]).toEqual(['comment', 'commented on', String(t.member._id)]);
    await authed(request(app).put('/api/notifications/preferences'), t.tokens.owner).send({ comment: { inApp: false } }).expect(200);
    await api.create(t.tokens.member, t.card.id, { id: cid(), text: 'Again', clientMutationId: mid() }).expect(200);
    await until(t.seen.owner, 'comment:created', 2);
    await settle();
    expect(named(t.seen.owner, 'notification:new')).toHaveLength(1);
  });

  test('a repeated create sends nothing again; a failed one sends nothing at all', async () => {
    const t = await team();
    const sent = { id: cid(), text: '@Mimansa once', clientMutationId: mid() };
    await api.create(t.tokens.owner, t.card.id, sent).expect(200);
    await api.create(t.tokens.owner, t.card.id, sent).expect(200);
    await until(t.seen.member, 'comment:created', 1);
    await settle();
    expect(named(t.seen.member, 'comment:created')).toHaveLength(1);
    expect(named(t.seen.member, 'notification:new')).toHaveLength(1);

    jest.spyOn(Notification, 'insertMany').mockRejectedValueOnce(new Error('disk full'));
    await api.create(t.tokens.owner, t.card.id, { id: cid(), text: '@Mimansa fails', clientMutationId: mid() }).expect(500);
    await settle();
    expect(named(t.seen.member, 'comment:created')).toHaveLength(1);
    expect(named(t.seen.member, 'notification:new')).toHaveLength(1);
  });
});

describe('comment:updated and comment:deleted', () => {
  test('a reaction sends comment:updated with the reactions, to everyone in the room, and notifies nobody', async () => {
    const t = await team();
    const sent = { id: cid(), text: 'Ship it?', clientMutationId: mid() };
    await api.create(t.tokens.member, t.card.id, sent).expect(200);
    await until(t.seen.owner, 'comment:created', 1);
    await until(t.seen.owner, 'notification:new', 1); // the owner is the assignee
    const body = { emoji: '🚀', on: true, clientMutationId: mid() };
    const { comment, version } = (await api.react(t.tokens.owner, sent.id, body).expect(200)).body.data;
    expect([comment.edited, comment.reactions]).toEqual([false, [{ emoji: '🚀', userIds: [String(t.owner._id)] }]]);
    const [update] = await until(t.seen.member, 'comment:updated', 1);
    expect(update.payload).toEqual(event(t, t.owner, body.clientMutationId, version, comment));
    await settle();
    expect(named(t.seen.member, 'notification:new')).toHaveLength(0);
    expect(named(t.seen.owner, 'notification:new')).toHaveLength(1);
  });


  test('an edit sends the edited comment; only a newly mentioned person is notified', async () => {
    const t = await team();
    const sent = { id: cid(), text: 'Draft', clientMutationId: mid() };
    await api.create(t.tokens.member, t.card.id, sent).expect(200);
    await until(t.seen.owner, 'notification:new', 1); // the owner is the assignee
    const edit = { text: 'Final, @Tirth', clientMutationId: mid() };
    const { comment, version } = (await api.edit(t.tokens.member, sent.id, edit).expect(200)).body.data;
    expect(comment.edited).toBe(true);
    const [update] = await until(t.seen.owner, 'comment:updated', 1);
    expect(update.payload).toEqual(event(t, t.member, edit.clientMutationId, version, comment));
    expect((await until(t.seen.member, 'comment:updated', 1))[0].payload).toEqual(update.payload);
    const notes = await until(t.seen.owner, 'notification:new', 2);
    expect([notes[1].payload.type, notes[1].payload.quote]).toEqual(['mention', 'Final, @Tirth']);
    // Editing again with the same mention notifies nobody.
    await api.edit(t.tokens.member, sent.id, { text: 'Final again, @Tirth', clientMutationId: mid() }).expect(200);
    await until(t.seen.owner, 'comment:updated', 2);
    await settle();
    expect(named(t.seen.owner, 'notification:new')).toHaveLength(2);
  });

  test('a delete sends the whole comment as it was; the versions of create, edit and delete follow one another', async () => {
    const t = await team();
    const sent = { id: cid(), text: 'Short-lived', reply: true, clientMutationId: mid() };
    const created = (await api.create(t.tokens.member, t.card.id, sent).expect(200)).body.data;
    const edited = (await api.edit(t.tokens.member, sent.id, { text: 'Edited', clientMutationId: mid() }).expect(200)).body.data;
    const del = { clientMutationId: mid() };
    const { version } = (await api.remove(t.tokens.member, sent.id, del).expect(200)).body.data;
    const [gone] = await until(t.seen.owner, 'comment:deleted', 1);
    expect(gone.payload).toEqual(event(t, t.member, del.clientMutationId, version, edited.comment));
    expect(gone.payload.comment).toEqual({ ...created.comment, text: 'Edited', edited: true });
    expect([created.version, edited.version, version]).toEqual([created.version, created.version + 1, created.version + 2]);
    expect(t.seen.member.filter((e) => e.name.startsWith('comment:')).map((e) => [e.name, e.payload.version]))
      .toEqual([['comment:created', created.version], ['comment:updated', created.version + 1], ['comment:deleted', created.version + 2]]);
    // A repeated delete sends nothing again.
    await api.remove(t.tokens.member, sent.id, del).expect(200);
    await settle();
    expect(named(t.seen.owner, 'comment:deleted')).toHaveLength(1);
  });

  test('refused edits and deletes send nothing', async () => {
    const t = await team();
    const sent = { id: cid(), text: 'Mine', clientMutationId: mid() };
    await api.create(t.tokens.member, t.card.id, sent).expect(200);
    await until(t.seen.owner, 'comment:created', 1);
    await api.edit(t.tokens.owner, sent.id, { text: 'Not yours', clientMutationId: mid() }).expect(403);
    await api.remove(t.tokens.owner, sent.id, { clientMutationId: mid() }).expect(403);
    await settle();
    expect(t.seen.member.map((e) => e.name)).toEqual(['comment:created']);
  });
});
