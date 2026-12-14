import { jest } from '@jest/globals';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import * as models from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { ALREADY_IN_WORKSPACE, INVITATION_TTL_MS } from '../../src/services/invitationService.js';
import { supportsTransactions } from '../../src/services/workspaceService.js';
import { createToken, hashToken } from '../../src/utils/tokenHash.js';

// Atlas is a replica set, so in production the three writes of an acceptance run in one
// transaction. This file runs them against a one-member in-memory replica set on this machine.
const { Invitation, Membership, Notification, User, Workspace } = models;
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';

let replSet;
let passwordHash;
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

let colour = 0;
const person = (first) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
  passwordHash, color: `var(--user-${(colour++ % 8) + 1})`, verified: true,
});
async function workspaceOf(owner, slug) {
  const workspace = await Workspace.create({ name: `Space ${slug}`, slug, badge: 'SP', owner: owner._id });
  await Membership.create({ user: owner._id, workspace: workspace._id, role: 'owner' });
  await User.updateOne({ _id: owner._id }, { activeWorkspace: workspace._id });
  return workspace;
}
async function invitation(workspace, inviter, email) {
  const token = createToken();
  const doc = await Invitation.create({
    tokenHash: hashToken(token), workspace: workspace._id, inviter: inviter._id, email, role: 'member',
    expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
  });
  return { token, id: doc._id };
}
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const accept = (token, access) => request(app).post(`/api/invites/${token}/accept`).set('Authorization', `Bearer ${access}`);

async function setup() {
  const owner = await person('Tirth');
  const workspace = await workspaceOf(owner, 'team-3');
  const ada = await person('Ada');
  return { owner, workspace, ada, link: await invitation(workspace, owner, ada.email), access: await signIn(ada) };
}
async function stateOf({ ada, link }) {
  const [invite, user, memberships] = await Promise.all([Invitation.findById(link.id), User.findById(ada._id), Membership.find({ user: ada._id })]);
  return { invitation: invite.status, activeWorkspace: user.activeWorkspace ? String(user.activeWorkspace) : null, memberships: memberships.map((m) => String(m.workspace)) };
}
const untouched = { invitation: 'pending', activeWorkspace: null, memberships: [] };

describe('POST /api/invites/:token/accept with transactions', () => {
  test('detects transactions and runs the three writes in one', async () => {
    expect(await supportsTransactions()).toBe(true);
    const t = await setup();
    const transaction = jest.spyOn(mongoose.connection, 'transaction');
    expect((await accept(t.link.token, t.access).expect(200)).body).toEqual({ success: true, message: 'OK', data: null });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(await stateOf(t)).toEqual({ invitation: 'accepted', activeWorkspace: String(t.workspace._id), memberships: [String(t.workspace._id)] });
  });

  test.each([
    ['the claim', () => jest.spyOn(Invitation, 'updateOne').mockRejectedValueOnce(new Error('disk full'))],
    ['the membership', () => jest.spyOn(Membership, 'create').mockRejectedValueOnce(new Error('disk full'))],
    ['the active workspace', () => jest.spyOn(User, 'updateOne').mockRejectedValueOnce(new Error('disk full'))],
  ])('%s write fails: the transaction rolls everything back, with no manual undo', async (_, fail) => {
    const t = await setup();
    fail();
    const deleteOne = jest.spyOn(Membership, 'deleteOne');
    expect((await accept(t.link.token, t.access).expect(500)).body).toEqual({ success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(deleteOne).not.toHaveBeenCalled();
    expect(await stateOf(t)).toEqual(untouched);
    jest.restoreAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await accept(t.link.token, t.access).expect(200);
  });

  test('another request moves her active workspace mid-way: 409, rolled back, and its value is kept', async () => {
    const t = await setup();
    const manish = await person('Manish');
    const other = await workspaceOf(manish, 'elsewhere');
    const create = Membership.create.bind(Membership);
    jest.spyOn(Membership, 'create').mockImplementationOnce(async (...args) => {
      await User.updateOne({ _id: t.ada._id }, { activeWorkspace: other._id }); // outside the transaction
      return create(...args);
    });
    expect((await accept(t.link.token, t.access).expect(409)).body).toEqual({ success: false, message: ALREADY_IN_WORKSPACE });
    expect(await stateOf(t)).toEqual({ ...untouched, activeWorkspace: String(other._id) });
  });

  test('the same invitation five times at once: exactly one succeeds', async () => {
    const t = await setup();
    const responses = await Promise.all(Array.from({ length: 5 }, () => accept(t.link.token, t.access)));
    expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
    expect(responses.filter((r) => r.status !== 200).every((r) => [404, 409].includes(r.status))).toBe(true);
    expect(await stateOf(t)).toEqual({ invitation: 'accepted', activeWorkspace: String(t.workspace._id), memberships: [String(t.workspace._id)] });
  });

  test('invitations from two workspaces at once, repeatedly: one membership, the other invitation stays pending', async () => {
    for (let round = 0; round < 5; round += 1) {
      const owners = [await person(`Owner${round}a`), await person(`Owner${round}b`)];
      const spaces = [await workspaceOf(owners[0], `first-${round}`), await workspaceOf(owners[1], `second-${round}`)];
      const ada = await person(`Ada${round}`);
      const links = [await invitation(spaces[0], owners[0], ada.email), await invitation(spaces[1], owners[1], ada.email)];
      const access = await signIn(ada);
      const responses = await Promise.all(links.map((l) => accept(l.token, access)));
      expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
      const winner = responses.findIndex((r) => r.status === 200);
      const memberships = await Membership.find({ user: ada._id });
      expect(memberships.map((m) => String(m.workspace))).toEqual([String(spaces[winner]._id)]);
      expect(String((await User.findById(ada._id)).activeWorkspace)).toBe(String(spaces[winner]._id));
      expect((await Invitation.findById(links[1 - winner].id)).status).toBe('pending');
    }
  });

  test('accepting while creating a workspace of her own: exactly one wins', async () => {
    for (let round = 0; round < 5; round += 1) {
      const owner = await person(`Owner${round}`);
      const workspace = await workspaceOf(owner, `team-${round}`);
      const ada = await person(`Ada${round}`);
      const link = await invitation(workspace, owner, ada.email);
      const access = await signIn(ada);
      const [accepted, created] = await Promise.all([
        accept(link.token, access),
        request(app).post('/api/workspaces').set('Authorization', `Bearer ${access}`).send({ name: `Mine ${round}`, slug: `mine-${round}` }),
      ]);
      expect([accepted.status, created.status].filter((s) => s === 200 || s === 201)).toHaveLength(1);
      const memberships = await Membership.find({ user: ada._id });
      expect(memberships).toHaveLength(1);
      expect(String((await User.findById(ada._id)).activeWorkspace)).toBe(String(memberships[0].workspace));
    }
  });
});

describe('the inviter\'s notification with transactions', () => {
  test('a transaction retried after a transient error still gives exactly one notification', async () => {
    const t = await setup();
    const create = Membership.create.bind(Membership);
    const transient = new mongoose.mongo.MongoServerError({ message: 'Write conflict during plan execution', code: 112, errorLabels: ['TransientTransactionError'] });
    const attempts = jest.spyOn(Membership, 'create').mockRejectedValueOnce(transient).mockImplementation((...args) => create(...args));
    await accept(t.link.token, t.access).expect(200);
    expect(attempts).toHaveBeenCalledTimes(2); // the whole transaction ran twice
    const notes = await Notification.find();
    expect(notes.map((n) => [String(n.recipient), n.type, n.text, String(n.actor)])).toEqual([[String(t.owner._id), 'role', 'accepted your invitation', String(t.ada._id)]]);
  });

  test('a rolled-back acceptance notifies nobody', async () => {
    const t = await setup();
    jest.spyOn(User, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
    await accept(t.link.token, t.access).expect(500);
    expect(await Notification.countDocuments()).toBe(0);
  });

  test('invitations from two workspaces at once: only the inviter of the one that won is notified', async () => {
    const owners = [await person('OwnerA'), await person('OwnerB')];
    const spaces = [await workspaceOf(owners[0], 'first'), await workspaceOf(owners[1], 'second')];
    const ada = await person('Ada');
    const links = [await invitation(spaces[0], owners[0], ada.email), await invitation(spaces[1], owners[1], ada.email)];
    const access = await signIn(ada);
    const responses = await Promise.all(links.map((l) => accept(l.token, access)));
    const winner = responses.findIndex((r) => r.status === 200);
    expect((await Notification.find()).map((n) => String(n.recipient))).toEqual([String(owners[winner]._id)]);
  });
});
