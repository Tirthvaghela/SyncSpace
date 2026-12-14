import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { ActivityLog, Board, Membership, MutationRecord, Notification, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { outbox } from '../../src/services/email/emailService.js';
import { useTestDatabase } from '../setup/database.js';

// POST /api/access-requests, as the frontend's mock handles it
// (client/src/mocks/handlers/workspaces.js): a role notification to each owner, nothing stored.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(30_000);

const OK = { success: true, message: 'OK', data: null };
const ENDED = { success: false, message: 'Your session has ended. Log in again.' };
const NO_WORKSPACE = { success: false, message: 'Join a workspace first.' };

let passwordHash;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

let colour = 0;
const person = (first, extra = {}) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}${colour}@team3.dev`,
  passwordHash, color: `var(--user-${(colour++ % 8) + 1})`, verified: true, ...extra,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const ask = (token, body) => {
  const call = request(app).post('/api/access-requests');
  const withAuth = token ? call.set('Authorization', `Bearer ${token}`) : call;
  return body === undefined ? withAuth : withAuth.send(body);
};
const inbox = async (token) => (await request(app).get('/api/notifications').set('Authorization', `Bearer ${token}`).expect(200)).body.data;
const id = (user) => String(user._id);
const texts = async () => (await Notification.find().sort({ _id: 1 }).lean()).map((n) => n.text);

// Two owners, an admin, a member and a Viewer in one workspace, and an owner elsewhere.
async function team() {
  const [owner, coOwner, admin, member, viewer, stranger] = await Promise.all(['Tirth', 'Ada', 'Aadarsh', 'Mimansa', 'Manish', 'Olivia'].map((n) => person(n)));
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [coOwner, 'owner'], [admin, 'admin'], [member, 'member'], [viewer, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const elsewhere = await Workspace.create({ name: 'Elsewhere', slug: 'elsewhere', badge: 'EL', owner: stranger._id });
  await Membership.create({ user: stranger._id, workspace: elsewhere._id, role: 'owner' });
  await User.updateOne({ _id: stranger._id }, { activeWorkspace: elsewhere._id });
  const people = { owner, coOwner, admin, member, viewer, stranger };
  const tokens = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([key, user]) => [key, await signIn(user)])));
  return { ...people, workspace, tokens };
}

describe('POST /api/access-requests', () => {
  test("notifies every owner with a role notification about no board, in the inbox shape, and answers null", async () => {
    const t = await team();
    expect((await ask(t.tokens.member, { page: 'Settings' }).expect(200)).body).toEqual(OK);
    for (const owner of [t.owner, t.coOwner]) {
      const token = owner === t.owner ? t.tokens.owner : t.tokens.coOwner;
      expect(await inbox(token)).toEqual([{
        id: expect.any(String), userId: id(owner), type: 'role', actorId: id(t.member), boardId: null, cardId: null,
        text: 'asked for access to Settings', quote: null, createdAt: expect.any(String), read: false,
      }]);
    }
    const stored = await Notification.find().lean();
    expect(stored.map((n) => [n.board, n.card, n.quote])).toEqual([[null, null, null], [null, null, null]]);
  });

  test('owners only: admins, members, Viewers and other workspaces hear nothing', async () => {
    const t = await team();
    await ask(t.tokens.viewer, { page: 'This board' }).expect(200);
    await ask(t.tokens.admin, { page: 'Monitoring' }).expect(200);
    const recipients = (await Notification.find().lean()).map((n) => String(n.recipient));
    expect(new Set(recipients)).toEqual(new Set([id(t.owner), id(t.coOwner)]));
    expect(recipients).toHaveLength(4);
    for (const who of ['admin', 'member', 'viewer', 'stranger']) expect(await inbox(t.tokens[who])).toEqual([]);
  });

  test('an owner who asks is not notified, the other owner is; a sole owner asking notifies nobody', async () => {
    const t = await team();
    await ask(t.tokens.owner, { page: 'Integrations' }).expect(200);
    expect((await Notification.find().lean()).map((n) => String(n.recipient))).toEqual([id(t.coOwner)]);
    await ask(t.tokens.stranger, { page: 'Settings' }).expect(200); // the only owner of their workspace
    expect(await Notification.countDocuments()).toBe(1);
  });

  test("an owner with in-app role notifications off is not notified; turning them on again works", async () => {
    const t = await team();
    await request(app).put('/api/notifications/preferences').set('Authorization', `Bearer ${t.tokens.coOwner}`)
      .send({ mention: { inApp: true }, assignment: { inApp: true }, due: { inApp: true }, comment: { inApp: true }, role: { inApp: false, email: true } }).expect(200);
    await ask(t.tokens.member, { page: 'Settings' }).expect(200);
    expect((await Notification.find().lean()).map((n) => String(n.recipient))).toEqual([id(t.owner)]);
    // With every owner's preference off, the request still succeeds and writes nothing.
    await User.updateOne({ _id: t.owner._id }, { 'notificationPreferences.role.inApp': false });
    expect((await ask(t.tokens.member, { page: 'Settings' }).expect(200)).body).toEqual(OK);
    expect(await Notification.countDocuments()).toBe(1);
    await User.updateOne({ _id: t.coOwner._id }, { 'notificationPreferences.role.inApp': true });
    await ask(t.tokens.member, { page: 'Members' }).expect(200);
    expect((await Notification.find({ recipient: t.coOwner._id }).lean()).map((n) => n.text)).toEqual(['asked for access to Members']);
  });

  test('page: trimmed, then cut to 40 characters', async () => {
    const t = await team();
    await ask(t.tokens.member, { page: '   Settings  ' }).expect(200);
    await ask(t.tokens.member, { page: 'p'.repeat(40) }).expect(200);
    await ask(t.tokens.member, { page: `  ${'q'.repeat(41)}` }).expect(200);
    await ask(t.tokens.member, { page: `${'r'.repeat(10)} and the rest of a very long page name` }).expect(200);
    const mine = (await Notification.find({ recipient: t.owner._id }).sort({ _id: 1 }).lean()).map((n) => n.text);
    expect(mine).toEqual([
      'asked for access to Settings',
      `asked for access to ${'p'.repeat(40)}`,
      `asked for access to ${'q'.repeat(40)}`,
      'asked for access to rrrrrrrrrr and the rest of a very long p',
    ]);
  });

  test('page: any value becomes a string as in the mock; missing, empty and blank pages are allowed', async () => {
    const t = await team();
    const cases = [
      [{ page: 42 }, 'asked for access to 42'],
      [{ page: true }, 'asked for access to true'],
      [{ page: ['Settings', 'Members'] }, 'asked for access to Settings,Members'],
      [{ page: { name: 'x' } }, 'asked for access to [object Object]'],
      // The mock's text is "asked for access to " here; the Notification model trims stored text.
      [{ page: null }, 'asked for access to'],
      [{ page: '' }, 'asked for access to'],
      [{ page: '   \n\t ' }, 'asked for access to'],
      [{}, 'asked for access to'],
      [undefined, 'asked for access to'], // no body at all
      [[{ page: 'Settings' }], 'asked for access to'], // not an object: no page
      [{ page: 'Settings', extra: 'ignored', userId: id(t.admin) }, 'asked for access to Settings'],
    ];
    for (const [body, text] of cases) {
      expect([body, (await ask(t.tokens.member, body).expect(200)).body]).toEqual([body, OK]);
      const [latest] = await Notification.find({ recipient: t.owner._id }).sort({ _id: -1 }).limit(1).lean();
      expect([body, latest.text, String(latest.actor)]).toEqual([body, text, id(t.member)]);
    }
  });

  test('every request notifies again: there is nothing to deduplicate, as in the mock', async () => {
    const t = await team();
    await ask(t.tokens.member, { page: 'Settings' }).expect(200);
    await ask(t.tokens.member, { page: 'Settings' }).expect(200);
    expect(await Notification.countDocuments({ recipient: t.owner._id })).toBe(2);
  });

  test('stores no request and changes nothing else: no new collection, no email, no activity or repeat record', async () => {
    const t = await team();
    const collections = async () => (await mongoose.connection.db.listCollections().toArray()).map((c) => c.name).sort();
    const before = { names: await collections(), users: await User.find().lean(), workspaces: await Workspace.find().lean(), memberships: await Membership.find().lean(), sent: outbox.length };
    await ask(t.tokens.member, { page: 'Settings' }).expect(200);
    expect(await collections()).toEqual(before.names);
    expect(before.names.some((name) => /access/i.test(name))).toBe(false);
    expect(await User.find().lean()).toEqual(before.users);
    expect(await Workspace.find().lean()).toEqual(before.workspaces);
    expect(await Membership.find().lean()).toEqual(before.memberships);
    expect(await Board.countDocuments()).toBe(0);
    expect(await ActivityLog.countDocuments()).toBe(0);
    expect(await MutationRecord.countDocuments()).toBe(0);
    expect(outbox.length).toBe(before.sent);
    expect(await texts()).toEqual(['asked for access to Settings', 'asked for access to Settings']);
  });

  test('needs a session (401), a verified account (403) and a workspace (403)', async () => {
    const t = await team();
    expect((await ask(null, { page: 'Settings' }).expect(401)).body).toEqual(ENDED);
    expect((await ask('not-a-token', { page: 'Settings' }).expect(401)).body).toEqual(ENDED);
    await User.updateOne({ _id: t.member._id }, { verified: false });
    expect((await ask(t.tokens.member, { page: 'Settings' }).expect(403)).body)
      .toEqual({ success: false, message: 'Verify your email before continuing.', data: { unverified: true } });
    const loner = await person('Loner');
    expect((await ask(await signIn(loner), { page: 'Settings' }).expect(403)).body).toEqual(NO_WORKSPACE);
    // Removed from the workspace: no workspace any more.
    await Membership.deleteOne({ user: t.admin._id });
    expect((await ask(t.tokens.admin, { page: 'Settings' }).expect(403)).body).toEqual(NO_WORKSPACE);
    expect(await Notification.countDocuments()).toBe(0);
  });

  test('a malformed JSON body is refused (400) and notifies nobody', async () => {
    const t = await team();
    const { body } = await request(app).post('/api/access-requests').set('Authorization', `Bearer ${t.tokens.member}`)
      .set('Content-Type', 'application/json').send('{"page":').expect(400);
    expect(body).toEqual({ success: false, message: 'Request body is not valid JSON' });
    expect(await Notification.countDocuments()).toBe(0);
  });

  test('a failure while notifying leaves no notification behind (standalone: removed again)', async () => {
    const t = await team();
    const create = Notification.create.bind(Notification);
    let calls = 0;
    jest.spyOn(Notification, 'create').mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 2) throw new Error('disk full');
      return create(...args);
    });
    expect((await ask(t.tokens.member, { page: 'Settings' }).expect(500)).body).toEqual({ success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(await Notification.countDocuments()).toBe(0);
    jest.restoreAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await ask(t.tokens.member, { page: 'Settings' }).expect(200);
    expect(await Notification.countDocuments()).toBe(2);
  });
});
