import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { useCloudinaryForTests } from '../../src/config/cloudinary.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';
import { browserUpload, PNG, startFakeCloudinary } from '../setup/fakeCloudinary.js';
import {
  SECRET, connected, createBoard, join, pause, person, signIn, startRealtimeServer, workspaceOf,
} from './helpers.js';

// attachment:created and attachment:deleted (agreed with Aadarsh): board events through
// publishBoard, like comments, each with the next board version, after the change commits.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

let passwordHash;
let rt;
let cloud;
let seq = 0;
const mid = () => { seq += 1; return `m_att_ev_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword('correct-horse-battery-9'); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  cloud = await startFakeCloudinary();
  useCloudinaryForTests(cloud.config);
  rt = await startRealtimeServer();
});
afterEach(async () => {
  await rt.stop();
  useCloudinaryForTests(undefined);
  await cloud.close();
  jest.restoreAllMocks();
});

function record(client) {
  const events = [];
  client.onAny((name, payload) => events.push({ name, payload }));
  return events;
}
const named = (events, name) => events.filter((e) => e.name === name);
async function until(events, name, count, ms = 3000) {
  const begun = Date.now();
  while (named(events, name).length < count && Date.now() - begun < ms) await pause(20);
  return named(events, name);
}
const authed = (call, token) => call.set('Authorization', `Bearer ${token}`);

async function team() {
  const [owner, member, viewer] = await Promise.all([person('Tirth', 1, passwordHash), person('Mimansa', 3, passwordHash), person('Priyanka', 4, passwordHash)]);
  await workspaceOf(owner, 'team-3', [[member, 'member'], [viewer, 'viewer']]);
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
  return { owner, member, viewer, tokens, board, card, sockets, seen };
}

async function attach(t, clientMutationId) {
  const started = (await authed(request(app).post(`/api/cards/${t.card.id}/attachments/uploads`), t.tokens.member)
    .send({ fileName: 'shot.png', mimeType: 'image/png', size: PNG.length, clientMutationId: mid() }).expect(201)).body.data;
  await browserUpload(started.upload, PNG);
  return (await authed(request(app).post(`/api/attachments/${started.attachmentId}/confirm`), t.tokens.member).send({ clientMutationId }).expect(201)).body.data;
}

test('attachment:created carries the attachment as in the response, with the new version, to everyone in the room', async () => {
  const t = await team();
  const clientMutationId = mid();
  const { attachment, version } = await attach(t, clientMutationId);
  const expected = { boardId: t.board.id, version, actorId: String(t.member._id), clientMutationId, attachment };
  expect((await until(t.seen.owner, 'attachment:created', 1))[0].payload).toEqual(expected);
  expect((await until(t.seen.member, 'attachment:created', 1))[0].payload).toEqual(expected);
  await pause(500);
  // Nothing for the start of the upload or for someone who has not joined (a Viewer without access).
  expect(t.seen.owner.map((e) => e.name)).toEqual(['attachment:created']);
  expect(t.seen.viewer).toEqual([]);
});

test('a confirm repeated or sent twice publishes once', async () => {
  const t = await team();
  const started = (await authed(request(app).post(`/api/cards/${t.card.id}/attachments/uploads`), t.tokens.member)
    .send({ fileName: 'shot.png', mimeType: 'image/png', size: PNG.length, clientMutationId: mid() }).expect(201)).body.data;
  await browserUpload(started.upload, PNG);
  const confirmOnce = () => authed(request(app).post(`/api/attachments/${started.attachmentId}/confirm`), t.tokens.member).send({ clientMutationId: mid() });
  await Promise.all([confirmOnce(), confirmOnce(), confirmOnce()]);
  await until(t.seen.owner, 'attachment:created', 1);
  await pause(500);
  expect(named(t.seen.owner, 'attachment:created')).toHaveLength(1);
});

test('attachment:deleted carries { attachmentId, cardId } with the next version; a shared Viewer receives both events', async () => {
  const t = await team();
  await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
  await join(t.sockets.viewer, { boardId: t.board.id });
  const { attachment, version } = await attach(t, mid());
  const clientMutationId = mid();
  const res = await authed(request(app).delete(`/api/attachments/${attachment.id}`), t.tokens.owner).send({ clientMutationId }).expect(200);
  expect(res.body.data.version).toBe(version + 1);
  const expected = { boardId: t.board.id, version: version + 1, actorId: String(t.owner._id), clientMutationId, attachmentId: attachment.id, cardId: t.card.id };
  expect((await until(t.seen.viewer, 'attachment:deleted', 1))[0].payload).toEqual(expected);
  expect((await until(t.seen.member, 'attachment:deleted', 1))[0].payload).toEqual(expected);
  expect(named(t.seen.viewer, 'attachment:created')).toHaveLength(1);
});

test('a refused upload or a failed confirm publishes nothing and leaves the version alone', async () => {
  const t = await team();
  const before = (await Board.findById(t.board.id)).version;
  const started = (await authed(request(app).post(`/api/cards/${t.card.id}/attachments/uploads`), t.tokens.member)
    .send({ fileName: 'shot.png', mimeType: 'image/png', size: PNG.length, clientMutationId: mid() }).expect(201)).body.data;
  await authed(request(app).post(`/api/attachments/${started.attachmentId}/confirm`), t.tokens.member).send({ clientMutationId: mid() }).expect(409);
  await browserUpload(started.upload, PNG);
  cloud.failNext(1, 500);
  await authed(request(app).post(`/api/attachments/${started.attachmentId}/confirm`), t.tokens.member).send({ clientMutationId: mid() }).expect(502);
  await pause(500);
  expect(t.seen.owner).toEqual([]);
  expect((await Board.findById(t.board.id)).version).toBe(before);
});
