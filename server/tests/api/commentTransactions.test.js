import { jest } from '@jest/globals';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import * as models from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { supportsTransactions } from '../../src/services/workspaceService.js';

// Atlas is a replica set, so in production every comment write runs in one transaction. This
// file runs them against a one-member in-memory replica set on this machine.
const { ActivityLog, Board, Card, Comment, Membership, MutationRecord, Notification, User, Workspace } = models;
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
jest.setTimeout(60_000);

let replSet;
let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_${seq}`; };
const cid = () => { seq += 1; return `c_tx_${seq}`; };
beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const { hostname } = new URL(replSet.getUri());
  if (!['127.0.0.1', 'localhost'].includes(hostname)) throw new Error(`Refusing to test against ${hostname}`);
  await connectDatabase(replSet.getUri('syncspace-test'));
  await Promise.all(Object.values(models).map((model) => model.init()));
  passwordHash = await hashPassword(PASSWORD);
}, 180_000);
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
});
afterAll(async () => {
  await disconnectDatabase();
  await replSet?.stop();
});

const authed = (call, token) => call.set('Authorization', `Bearer ${token}`);
const api = {
  create: (token, cardId, body) => authed(request(app).post(`/api/cards/${cardId}/comments`), token).send(body),
  edit: (token, id, body) => authed(request(app).patch(`/api/comments/${id}`), token).send(body),
  remove: (token, id, body) => authed(request(app).delete(`/api/comments/${id}`), token).send(body),
};

// Owner and admin; the owner adds the card, so is its assignee.
async function team() {
  const [owner, admin] = await Promise.all(['Tirth', 'Aadarsh'].map((first, i) => User.create({
    name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
    passwordHash, color: `var(--user-${i + 1})`, verified: true,
  })));
  const workspace = await Workspace.create({ name: 'Space', slug: 'team-3', badge: 'SP', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [admin, 'admin']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const signIn = async (u) => (await request(app).post('/api/auth/login').send({ email: u.email, password: PASSWORD }).expect(200)).body.data.accessToken;
  const tokens = { owner: await signIn(owner), admin: await signIn(admin) };
  const board = (await authed(request(app).post('/api/boards'), tokens.owner).send({ name: 'Sprint', template: 'sprint' }).expect(201)).body.data;
  const { lists } = (await authed(request(app).get(`/api/boards/${board.id}`), tokens.owner).expect(200)).body.data;
  const { card } = (await authed(request(app).post(`/api/boards/${board.id}/cards`), tokens.owner)
    .send({ listId: lists[1].id, title: 'Card', position: 1, clientMutationId: mid() }).expect(201)).body.data;
  return { owner, admin, tokens, board, card };
}
const boardVersion = async (id) => (await Board.findById(id)).version;
const counts = async () => [await Comment.countDocuments(), await Notification.countDocuments(), await ActivityLog.countDocuments({ text: /^commented/ })];

describe('comment writes with transactions', () => {
  test('detects transactions and adds a comment in one', async () => {
    expect(await supportsTransactions()).toBe(true);
    const t = await team();
    const transaction = jest.spyOn(mongoose.connection, 'transaction');
    const { version } = (await api.create(t.tokens.admin, t.card.id, { id: cid(), text: '@Tirth hi', clientMutationId: mid() }).expect(200)).body.data;
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(version).toBe(await boardVersion(t.board.id));
    expect(await counts()).toEqual([1, 1, 1]);
  });

  test.each([
    ['the board version', () => jest.spyOn(Board, 'findOneAndUpdate').mockRejectedValueOnce(new Error('disk full'))],
    ['the comment insert', () => jest.spyOn(Comment, 'create').mockRejectedValueOnce(new Error('disk full'))],
    ['the notifications', () => jest.spyOn(Notification, 'insertMany').mockRejectedValueOnce(new Error('disk full'))],
    ['the activity entry', () => jest.spyOn(ActivityLog, 'insertMany').mockRejectedValueOnce(new Error('disk full'))],
    ['the repeat record', () => jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'))],
  ])('create: %s fails → everything rolls back with no manual undo, the version included; a retry works', async (_, fail) => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    const sent = { id: cid(), text: '@Tirth check', clientMutationId: mid() };
    fail();
    const deleteOne = jest.spyOn(Comment, 'deleteOne');
    await api.create(t.tokens.admin, t.card.id, sent).expect(500);
    expect(deleteOne).not.toHaveBeenCalled();
    expect(await counts()).toEqual([0, 0, 0]);
    expect(await MutationRecord.exists({ clientMutationId: sent.clientMutationId })).toBeNull();
    expect(await boardVersion(t.board.id)).toBe(before);
    jest.restoreAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await api.create(t.tokens.admin, t.card.id, sent).expect(200);
    expect(await counts()).toEqual([1, 1, 1]);
  });

  test('edit: a failure rolls back the text and the new mention, with no manual undo', async () => {
    const t = await team();
    const sent = { id: cid(), text: 'Before', clientMutationId: mid() };
    await api.create(t.tokens.admin, t.card.id, sent).expect(200);
    const before = await boardVersion(t.board.id);
    const notes = await Notification.countDocuments();
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
    const undo = jest.spyOn(Comment, 'updateOne');
    await api.edit(t.tokens.admin, sent.id, { text: '@Tirth after', clientMutationId: mid() }).expect(500);
    expect(undo).not.toHaveBeenCalled();
    const stored = await Comment.findOne({ clientId: sent.id });
    expect([stored.text, stored.editedAt]).toEqual(['Before', null]);
    expect(await Notification.countDocuments()).toBe(notes);
    expect(await boardVersion(t.board.id)).toBe(before);
  });

  test('delete: a failure rolls back, with no manual undo', async () => {
    const t = await team();
    const sent = { id: cid(), text: 'Stay', clientMutationId: mid() };
    await api.create(t.tokens.admin, t.card.id, sent).expect(200);
    const before = await Comment.findOne({ clientId: sent.id }).lean();
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
    const putBack = jest.spyOn(Comment.collection, 'insertMany');
    await api.remove(t.tokens.admin, sent.id, { clientMutationId: mid() }).expect(500);
    expect(putBack).not.toHaveBeenCalled();
    expect(await Comment.findOne({ clientId: sent.id }).lean()).toEqual(before);
  });

  test('simultaneous comments on one board all succeed, each raising the version once', async () => {
    const t = await team();
    const before = await boardVersion(t.board.id);
    const answers = await Promise.all(Array.from({ length: 5 }, (_, i) => api.create(i % 2 ? t.tokens.owner : t.tokens.admin, t.card.id, { id: cid(), text: `Note ${i}`, clientMutationId: mid() })));
    expect(answers.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(answers.map((r) => r.body.data.version).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5].map((n) => before + n));
    expect(await boardVersion(t.board.id)).toBe(before + 5);
    expect(await Comment.countDocuments()).toBe(5);
  });

  test('a comment added while its card is being deleted never outlives the card', async () => {
    const t = await team();
    const [created, deleted] = await Promise.all([
      api.create(t.tokens.admin, t.card.id, { id: cid(), text: 'Racing', clientMutationId: mid() }),
      authed(request(app).delete(`/api/cards/${t.card.id}`), t.tokens.owner).send({ clientMutationId: mid() }),
    ]);
    expect(deleted.status).toBe(200);
    expect([200, 404]).toContain(created.status);
    expect(await Card.countDocuments()).toBe(0);
    expect(await Comment.countDocuments()).toBe(0);
  });
});
