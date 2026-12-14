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

// Revoking and resending with transactions (Atlas is a replica set), and both against accepting,
// which runs its three writes in one transaction. Runs against a one-member in-memory replica set.
const { Invitation, Membership, MutationRecord, User, Workspace } = models;
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
jest.setTimeout(60_000);

let replSet;
let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_invtx_${seq}`; };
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
  resend: (token, id) => authed(request(app).post(`/api/workspace/invitations/${id}/resend`), token).send({ clientMutationId: mid() }),
  revoke: (token, id, clientMutationId = mid()) => authed(request(app).delete(`/api/workspace/invitations/${id}`), token).send({ clientMutationId }),
  accept: (token, access) => authed(request(app).post(`/api/invites/${token}/accept`), access),
};
const tokenIn = (text) => text.match(/\/invite\/([A-Za-z0-9_-]+)/)[1];

// The owner of team-3 invites Ada, who has an account and no workspace.
async function team() {
  const [owner, ada] = await Promise.all(['Tirth', 'Ada'].map((first, i) => User.create({
    name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
    passwordHash, color: `var(--user-${i + 1})`, verified: true,
  })));
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  await Membership.create({ user: owner._id, workspace: workspace._id, role: 'owner' });
  await User.updateOne({ _id: owner._id }, { activeWorkspace: workspace._id });
  const signIn = async (u) => (await request(app).post('/api/auth/login').send({ email: u.email, password: PASSWORD }).expect(200)).body.data.accessToken;
  const tokens = { owner: await signIn(owner), ada: await signIn(ada) };
  await authed(request(app).post('/api/workspace/invites'), tokens.owner).send({ invites: [{ email: ada.email, role: 'member' }] }).expect(201);
  const link = tokenIn(outbox[0].text);
  outbox.length = 0;
  const invitation = await Invitation.findOne({ email: ada.email });
  // Emailed 11 minutes ago, so it can be re-sent (a resend waits 10 minutes, RESEND_COOLDOWN_MS).
  await Invitation.updateOne({ _id: invitation._id }, { $set: { expiresAt: new Date(invitation.expiresAt.getTime() - 11 * 60 * 1000) } });
  const id = String(invitation._id);
  return { owner, ada, workspace, tokens, link, id };
}
const statusOf = async (id) => (await Invitation.findById(id)).status;

describe('pending invitations with transactions', () => {
  test('a revoke runs in one transaction with its repeat record', async () => {
    expect(await supportsTransactions()).toBe(true);
    const t = await team();
    const transaction = jest.spyOn(mongoose.connection, 'transaction');
    await api.revoke(t.tokens.owner, t.id).expect(200);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(await statusOf(t.id)).toBe('revoked');
    await api.accept(t.link, t.tokens.ada).expect(404);
  });

  test('a revoke whose repeat record fails is rolled back: still pending, the link still works, the retry succeeds', async () => {
    const t = await team();
    const clientMutationId = mid();
    const update = MutationRecord.updateOne.bind(MutationRecord);
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full')).mockImplementation((...args) => update(...args));
    await api.revoke(t.tokens.owner, t.id, clientMutationId).expect(500);
    expect(await statusOf(t.id)).toBe('pending');
    await api.revoke(t.tokens.owner, t.id, clientMutationId).expect(200);
    expect(await statusOf(t.id)).toBe('revoked');
  });

  test('a revoke landing just before an acceptance claims it: the acceptance is refused and writes nothing', async () => {
    const t = await team();
    const exists = Membership.exists.bind(Membership);
    jest.spyOn(Membership, 'exists').mockImplementationOnce(async (...args) => {
      await api.revoke(t.tokens.owner, t.id).expect(200); // between the acceptance's checks and its claim
      return exists(...args);
    });
    await api.accept(t.link, t.tokens.ada).expect(404);
    expect(await statusOf(t.id)).toBe('revoked');
    expect(await Membership.exists({ user: t.ada._id })).toBeNull();
  });

  test('a resend landing just before an acceptance claims it: the old link is refused; the new one works', async () => {
    const t = await team();
    const exists = Membership.exists.bind(Membership);
    jest.spyOn(Membership, 'exists').mockImplementationOnce(async (...args) => {
      await api.resend(t.tokens.owner, t.id).expect(200);
      return exists(...args);
    });
    await api.accept(t.link, t.tokens.ada).expect(404);
    expect(await Membership.exists({ user: t.ada._id })).toBeNull();
    await api.accept(tokenIn(outbox[0].text), t.tokens.ada).expect(200);
  });

  test('a revoke and an acceptance at once, repeatedly: exactly one succeeds, and the state matches it', async () => {
    for (let round = 0; round < 6; round += 1) {
      const t = await team();
      const [revoke, accept] = await Promise.all([api.revoke(t.tokens.owner, t.id).then((r) => r), api.accept(t.link, t.tokens.ada).then((r) => r)]);
      const status = await statusOf(t.id);
      const member = await Membership.exists({ user: t.ada._id, workspace: t.workspace._id });
      if (revoke.status === 200) {
        expect([accept.status, status, member]).toEqual([404, 'revoked', null]);
      } else {
        expect([revoke.status, accept.status, status]).toEqual([409, 200, 'accepted']);
        expect(member).toBeTruthy();
      }
      await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
      await Promise.all(rateLimitStores.map((store) => store.resetAll()));
    }
  });
});
