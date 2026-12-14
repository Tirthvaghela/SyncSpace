import { jest } from '@jest/globals';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import * as models from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { outbox } from '../../src/services/email/emailService.js';
import { supportsTransactions } from '../../src/services/workspaceService.js';

// Atlas is a replica set, so in production assignment and mention notifications are written in
// one transaction with the change. An email is sent only after that transaction commits: never
// for an aborted one, and once only when the driver runs the transaction again after a
// transient error (the attempt that was rolled back wrote a notification too). Runs against a
// one-member in-memory replica set on this machine.
const { Board, Card, Comment, List, Membership, MutationRecord, Notification, User, Workspace } = models;
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
jest.setTimeout(60_000);

let replSet;
let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_mtx_${seq}`; };
const cid = () => { seq += 1; return `c_mtx_${seq}`; };
beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const { hostname } = new URL(replSet.getUri());
  if (!['127.0.0.1', 'localhost'].includes(hostname)) throw new Error(`Refusing to test against ${hostname}`);
  await connectDatabase(replSet.getUri('syncspace-test'));
  await Promise.all(Object.values(models).map((model) => model.init()));
  passwordHash = await hashPassword(PASSWORD);
}, 180_000);
beforeEach(async () => {
  outbox.length = 0;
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
  editCard: (token, cardId, changes, clientMutationId = mid()) => authed(request(app).patch(`/api/cards/${cardId}`), token).send({ changes, clientMutationId }),
  comment: (token, cardId, body) => authed(request(app).post(`/api/cards/${cardId}/comments`), token).send(body),
  editComment: (token, id, text, clientMutationId = mid()) => authed(request(app).patch(`/api/comments/${id}`), token).send({ text, clientMutationId }),
};
const recipients = () => outbox.map((m) => m.to).sort();

// Owner and two members; one card with no assignees.
async function team() {
  const [owner, member, priyanka] = await Promise.all(['Tirth', 'Mimansa', 'Priyanka'].map((first, i) => User.create({
    name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
    passwordHash, color: `var(--user-${i + 1})`, verified: true,
  })));
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [member, 'member'], [priyanka, 'member']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const board = await Board.create({ workspace: workspace._id, name: 'Sprint 14' });
  const todo = await List.create({ board: board._id, name: 'To do', position: 1 });
  await Card.create({ displayId: 'TND-7', board: board._id, list: todo._id, position: 1, title: 'Fix the login page' });
  const signIn = async (u) => (await request(app).post('/api/auth/login').send({ email: u.email, password: PASSWORD }).expect(200)).body.data.accessToken;
  const tokens = { owner: await signIn(owner), member: await signIn(member), priyanka: await signIn(priyanka) };
  return { owner, member, priyanka, board, tokens };
}
const transient = () => new mongoose.mongo.MongoServerError({ message: 'Write conflict during plan execution', code: 112, errorLabels: ['TransientTransactionError'] });
// The repeat record is the last write of each change, after its notifications are written.
const failRecordOnce = (error) => {
  const update = MutationRecord.updateOne.bind(MutationRecord);
  return jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(error).mockImplementation((...args) => update(...args));
};

describe('notification emails with transactions', () => {
  test('an assignment is emailed once, after its transaction; a repeat sends nothing more', async () => {
    expect(await supportsTransactions()).toBe(true);
    const t = await team();
    const transaction = jest.spyOn(mongoose.connection, 'transaction');
    const clientMutationId = mid();
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [String(t.member._id)] }, clientMutationId).expect(200);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(recipients()).toEqual(['mimansa@team3.dev']);
    expect(outbox[0].text).toContain(`http://localhost:5173/b/${t.board._id}/c/TND-7`);
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [String(t.member._id)] }, clientMutationId).expect(200);
    expect(outbox).toHaveLength(1);
  });

  test('aborted after the notification was written: nothing is stored and nothing is emailed; the retry emails once', async () => {
    const t = await team();
    const clientMutationId = mid();
    failRecordOnce(new Error('disk full'));
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [String(t.member._id)] }, clientMutationId).expect(500);
    expect(await Notification.countDocuments()).toBe(0);
    expect(outbox).toEqual([]);
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [String(t.member._id)] }, clientMutationId).expect(200);
    expect(recipients()).toEqual(['mimansa@team3.dev']);
  });

  test('run again after a transient error: the rolled-back attempt is never emailed; exactly one email and one notification', async () => {
    const t = await team();
    const attempts = jest.spyOn(Notification, 'insertMany');
    failRecordOnce(transient());
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [String(t.member._id), String(t.priyanka._id)] }).expect(200);
    expect(attempts).toHaveBeenCalledTimes(2);
    expect(await Notification.countDocuments()).toBe(2);
    expect(recipients()).toEqual(['mimansa@team3.dev', 'priyanka@team3.dev']);
  });

  test('a mention: aborted sends nothing; run again after a transient error emails once; a repeat sends nothing', async () => {
    const t = await team();
    const body = { id: cid(), text: '@Priyanka look', reply: false, clientMutationId: mid() };
    failRecordOnce(new Error('disk full'));
    await api.comment(t.tokens.owner, 'TND-7', body).expect(500);
    expect(outbox).toEqual([]);
    expect(await Comment.countDocuments()).toBe(0);
    jest.restoreAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    failRecordOnce(transient());
    await api.comment(t.tokens.owner, 'TND-7', body).expect(200);
    await api.comment(t.tokens.owner, 'TND-7', body).expect(200);
    expect(await Notification.countDocuments()).toBe(1);
    expect(recipients()).toEqual(['priyanka@team3.dev']);
  });

  test('a comment edit with a new mention: aborted sends nothing; the retry emails once', async () => {
    const t = await team();
    const { body } = await api.comment(t.tokens.owner, 'TND-7', { id: cid(), text: 'hi', reply: false, clientMutationId: mid() }).expect(200);
    const clientMutationId = mid();
    failRecordOnce(new Error('disk full'));
    await api.editComment(t.tokens.owner, body.data.comment.id, '@Mimansa hi', clientMutationId).expect(500);
    expect(outbox).toEqual([]);
    await api.editComment(t.tokens.owner, body.data.comment.id, '@Mimansa hi', clientMutationId).expect(200);
    await api.editComment(t.tokens.owner, body.data.comment.id, '@Mimansa hi', clientMutationId).expect(200);
    expect(recipients()).toEqual(['mimansa@team3.dev']);
  });
});
