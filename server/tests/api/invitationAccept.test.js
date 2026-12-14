import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Invitation, Membership, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { ALREADY_IN_WORKSPACE, INVITATION_GONE, INVITATION_TTL_MS } from '../../src/services/invitationService.js';
import { supportsTransactions } from '../../src/services/workspaceService.js';
import { createToken, hashToken } from '../../src/utils/tokenHash.js';
import { useTestDatabase } from '../setup/database.js';
import { captureLogs } from '../../src/utils/logger.js';

// POST /api/invites/:token/accept, as the mock (client/src/mocks/handlers/auth.js). The test
// database is a standalone server, so this file runs the path without transactions, where a
// failed step is undone by hand (invitationAcceptTransactions.test.js covers the other one).
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();

const GONE = { success: false, message: INVITATION_GONE };
const ALREADY = { success: false, message: ALREADY_IN_WORKSPACE };
const OK = { success: true, message: 'OK', data: null };

let passwordHash;
let logs;
let capture;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  logs = [];
  for (const level of ['log', 'info', 'warn', 'error']) jest.spyOn(console, level).mockImplementation((...args) => { logs.push(args.map(String).join(' ')); });
  // Every structured log record too, at every level (src/utils/logger.js), as readable lines.
  // The whole line (every field, for the checks that nothing secret is logged) and the message
  // alone (as console.error used to print it).
  capture = captureLogs({ format: 'pretty', onLine: (line, record) => { logs.push(line); if (record.msg) logs.push(record.msg); } });
  for (const stream of [process.stdout, process.stderr]) jest.spyOn(stream, 'write').mockImplementation((chunk) => { logs.push(String(chunk)); return true; });
});
afterEach(() => { capture.stop(); jest.restoreAllMocks(); });

let colour = 0;
const person = (first, extra = {}) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
  passwordHash, color: `var(--user-${(colour++ % 8) + 1})`, verified: true, ...extra,
});
async function workspaceOf(owner, slug) {
  const workspace = await Workspace.create({ name: `Space ${slug}`, slug, badge: 'SP', owner: owner._id });
  await Membership.create({ user: owner._id, workspace: workspace._id, role: 'owner' });
  await User.updateOne({ _id: owner._id }, { activeWorkspace: workspace._id });
  return workspace;
}
async function invitation(workspace, inviter, email, fields = {}) {
  const token = createToken();
  const doc = await Invitation.create({
    tokenHash: hashToken(token), workspace: workspace._id, inviter: inviter._id, email, role: 'member',
    expiresAt: new Date(Date.now() + INVITATION_TTL_MS), ...fields,
  });
  return { token, hash: hashToken(token), id: doc._id };
}
async function signIn(user) {
  return (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
}
const accept = (token, access) => {
  const call = request(app).post(`/api/invites/${encodeURIComponent(token)}/accept`);
  return access ? call.set('Authorization', `Bearer ${access}`) : call;
};
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

// Tirth owns team-3 and invites Ada, who has an account and no workspace yet.
async function setup(fields = {}) {
  const owner = await person('Tirth');
  const workspace = await workspaceOf(owner, 'team-3');
  const ada = await person('Ada');
  const link = await invitation(workspace, owner, ada.email, fields);
  return { owner, workspace, ada, link, access: await signIn(ada) };
}
// Everything acceptance could have written, for Ada and her invitation.
async function stateOf({ ada, link }) {
  const [invite, user, memberships] = await Promise.all([
    Invitation.findById(link.id), User.findById(ada._id), Membership.find({ user: ada._id }).sort({ _id: 1 }),
  ]);
  return {
    invitation: invite?.status ?? null,
    activeWorkspace: user.activeWorkspace ? String(user.activeWorkspace) : null,
    memberships: memberships.map((m) => [String(m.workspace), m.role]),
  };
}
const untouched = { invitation: 'pending', activeWorkspace: null, memberships: [] };

test('this file runs without transactions (the undo path)', async () => {
  expect(await supportsTransactions()).toBe(false);
});

describe('POST /api/invites/:token/accept: success', () => {
  test('200 with null; the invitation is accepted, Ada is a member with its role, and it is her active workspace', async () => {
    const t = await setup();
    const response = await accept(t.link.token, t.access).expect(200);
    expect(response.body).toEqual(OK);
    expect(await stateOf(t)).toEqual({ invitation: 'accepted', activeWorkspace: String(t.workspace._id), memberships: [[String(t.workspace._id), 'member']] });
  });

  test('GET /api/workspace then shows the invited workspace, her role, and her among the members', async () => {
    const t = await setup({ role: 'admin' });
    await accept(t.link.token, t.access).expect(200);
    const { body } = await request(app).get('/api/workspace').set('Authorization', `Bearer ${t.access}`).expect(200);
    expect(body.data.workspace).toEqual({ id: String(t.workspace._id), name: 'Space team-3', slug: 'team-3', badge: 'SP' });
    expect(body.data.role).toBe('admin');
    expect(body.data.members.map((m) => [m.email, m.role])).toEqual([['tirth@team3.dev', 'owner'], ['ada@team3.dev', 'admin']]);
    // The owner sees her too.
    const owner = await request(app).get('/api/workspace').set('Authorization', `Bearer ${await signIn(t.owner)}`).expect(200);
    expect(owner.body.data.members.map((m) => m.email)).toContain('ada@team3.dev');
  });

  test('a Viewer invitation makes a Viewer, who still sees only boards shared with them', async () => {
    const t = await setup({ role: 'viewer' });
    const ownerAccess = await signIn(t.owner);
    const board = (await request(app).post('/api/boards').set('Authorization', `Bearer ${ownerAccess}`).send({ name: 'Sprint', template: 'blank' }).expect(201)).body.data;
    await accept(t.link.token, t.access).expect(200);
    expect((await stateOf(t)).memberships).toEqual([[String(t.workspace._id), 'viewer']]);
    expect((await request(app).get('/api/boards').set('Authorization', `Bearer ${t.access}`).expect(200)).body.data).toEqual([]);
    await request(app).get(`/api/boards/${board.id}`).set('Authorization', `Bearer ${t.access}`).expect(403);
    await request(app).post(`/api/boards/${board.id}/cards`).set('Authorization', `Bearer ${t.access}`)
      .send({ listId: 'x', title: 'No', position: 1, clientMutationId: 'm_viewer' }).expect(403);
  });

  test('an invitation stored with different letter case still matches (emails are kept lowercase)', async () => {
    const owner = await person('Tirth');
    const workspace = await workspaceOf(owner, 'team-3');
    const ada = await person('Ada');
    const link = await invitation(workspace, owner, 'ADA@Team3.DEV');
    await accept(link.token, await signIn(ada)).expect(200);
  });

  test('a stale active workspace (no membership behind it) is replaced', async () => {
    const t = await setup();
    const gone = await Workspace.create({ name: 'Old', slug: 'old', badge: 'OL', owner: t.owner._id });
    await User.updateOne({ _id: t.ada._id }, { activeWorkspace: gone._id });
    await accept(t.link.token, t.access).expect(200);
    expect((await stateOf(t)).activeWorkspace).toBe(String(t.workspace._id));
  });

  test('a repeat after success: 404, nothing more is written', async () => {
    const t = await setup();
    await accept(t.link.token, t.access).expect(200);
    expect((await accept(t.link.token, t.access).expect(404)).body).toEqual(GONE);
    expect((await stateOf(t)).memberships).toHaveLength(1);
  });
});

describe('POST /api/invites/:token/accept: refused', () => {
  test('signed out: 401, nothing changes', async () => {
    const t = await setup();
    expect((await accept(t.link.token).expect(401)).body).toEqual({ success: false, message: 'Your session has ended. Log in again.' });
    expect(await stateOf(t)).toEqual(untouched);
  });

  test('an account no longer verified: 403 as on every other write, nothing changes', async () => {
    const t = await setup();
    await User.updateOne({ _id: t.ada._id }, { verified: false });
    expect((await accept(t.link.token, t.access).expect(403)).body).toEqual({ success: false, message: 'Verify your email before continuing.', data: { unverified: true } });
    expect(await stateOf(t)).toEqual(untouched);
  });

  test('another account: 403 with the mock\'s message, nothing changes', async () => {
    const t = await setup();
    const mimansa = await person('Mimansa');
    const response = await accept(t.link.token, await signIn(mimansa)).expect(403);
    expect(response.body).toEqual({ success: false, message: 'This invitation is for ada@team3.dev. Log in with that account to accept it.' });
    expect(await stateOf(t)).toEqual(untouched);
    expect(await Membership.exists({ user: mimansa._id })).toBeNull();
  });

  test('already in a workspace: 409, nothing changes', async () => {
    const t = await setup();
    const manish = await person('Manish');
    const other = await workspaceOf(manish, 'elsewhere');
    await Membership.create({ user: t.ada._id, workspace: other._id, role: 'member' });
    await User.updateOne({ _id: t.ada._id }, { activeWorkspace: other._id });
    expect((await accept(t.link.token, t.access).expect(409)).body).toEqual(ALREADY);
    expect(await stateOf(t)).toEqual({ invitation: 'pending', activeWorkspace: String(other._id), memberships: [[String(other._id), 'member']] });
  });

  test('a membership counts even when it is not the active workspace: 409', async () => {
    const t = await setup();
    const manish = await person('Manish');
    const other = await workspaceOf(manish, 'elsewhere');
    await Membership.create({ user: t.ada._id, workspace: other._id, role: 'viewer' });
    await accept(t.link.token, t.access).expect(409);
    expect((await stateOf(t)).invitation).toBe('pending');
  });

  test('the checks come in the mock\'s order: an unusable link before the account, the account before membership', async () => {
    const t = await setup();
    const mimansa = await person('Mimansa');
    const manish = await person('Manish');
    const other = await workspaceOf(manish, 'elsewhere');
    await Membership.create({ user: mimansa._id, workspace: other._id, role: 'member' });
    await User.updateOne({ _id: mimansa._id }, { activeWorkspace: other._id });
    const access = await signIn(mimansa);
    expect((await accept(createToken(), access).expect(404)).body).toEqual(GONE);
    expect((await accept(t.link.token, access).expect(403)).body.message).toMatch(/^This invitation is for ada@team3.dev/);
  });

  test.each([
    ['unknown', () => createToken()],
    ['too short', () => 'abc'],
    ['too long', () => 'a'.repeat(201)],
    ['with other characters', () => `${createToken().slice(0, 30)}!*$`],
  ])('an %s token: 404, nothing changes', async (_, make) => {
    const t = await setup();
    expect((await accept(make(), t.access).expect(404)).body).toEqual(GONE);
    expect(await stateOf(t)).toEqual(untouched);
  });

  test.each(['declined', 'accepted', 'revoked'])('a %s invitation: 404, nothing changes', async (status) => {
    const t = await setup({ status });
    expect((await accept(t.link.token, t.access).expect(404)).body).toEqual(GONE);
    expect(await stateOf(t)).toEqual({ ...untouched, invitation: status });
  });

  test('declined through the link first: accepting afterwards is 404', async () => {
    const t = await setup();
    await request(app).post(`/api/invites/${t.link.token}/decline`).expect(200);
    expect((await accept(t.link.token, t.access).expect(404)).body).toEqual(GONE);
    expect(await stateOf(t)).toEqual({ ...untouched, invitation: 'declined' });
  });

  test('expired, still waiting for MongoDB\'s TTL removal: 404, nothing changes', async () => {
    const t = await setup({ expiresAt: new Date(Date.now() - 1000) });
    expect((await accept(t.link.token, t.access).expect(404)).body).toEqual(GONE);
    expect(await stateOf(t)).toEqual(untouched);
  });

  test('expiring between the check and the claim: the claim refuses it, 404, nothing written', async () => {
    const t = await setup({ expiresAt: new Date(Date.now() + 60_000) });
    const exists = Membership.exists.bind(Membership);
    // Runs between the checks and the writes: the invitation expires in the meantime.
    jest.spyOn(Membership, 'exists').mockImplementationOnce(async (...args) => {
      await Invitation.updateOne({ _id: t.link.id }, { expiresAt: new Date(Date.now() - 1) });
      return exists(...args);
    });
    expect((await accept(t.link.token, t.access).expect(404)).body).toEqual(GONE);
    expect(await stateOf(t)).toEqual(untouched);
  });

  test.each([['workspace', (t) => Workspace.deleteOne({ _id: t.workspace._id })], ['inviter', (t) => User.deleteOne({ _id: t.owner._id })]])(
    'its %s no longer exists: 404, nothing changes',
    async (_, remove) => {
      const t = await setup();
      await remove(t);
      expect((await accept(t.link.token, t.access).expect(404)).body).toEqual(GONE);
      expect(await stateOf(t)).toEqual(untouched);
    },
  );
});

describe('POST /api/invites/:token/accept: concurrency', () => {
  test('the same invitation five times at once: exactly one succeeds, one membership', async () => {
    const t = await setup();
    const responses = await Promise.all(Array.from({ length: 5 }, () => accept(t.link.token, t.access)));
    expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of responses.filter((x) => x.status !== 200)) expect([GONE, ALREADY]).toContainEqual(r.body);
    expect(await stateOf(t)).toEqual({ invitation: 'accepted', activeWorkspace: String(t.workspace._id), memberships: [[String(t.workspace._id), 'member']] });
  });

  test('invitations from two workspaces at once, repeatedly: never two memberships; the loser is put back', async () => {
    for (let round = 0; round < 5; round += 1) {
      const owner = await person(`Owner${round}a`);
      const other = await person(`Owner${round}b`);
      const first = await workspaceOf(owner, `first-${round}`);
      const second = await workspaceOf(other, `second-${round}`);
      const ada = await person(`Ada${round}`);
      const links = [await invitation(first, owner, ada.email), await invitation(second, other, ada.email)];
      const access = await signIn(ada);
      const responses = await Promise.all(links.map((l) => accept(l.token, access)));
      expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(responses.find((r) => r.status === 409).body).toEqual(ALREADY);
      const winner = responses.findIndex((r) => r.status === 200);
      const memberships = await Membership.find({ user: ada._id });
      expect(memberships).toHaveLength(1);
      expect(String(memberships[0].workspace)).toBe(String([first, second][winner]._id));
      expect(String((await User.findById(ada._id)).activeWorkspace)).toBe(String([first, second][winner]._id));
      expect((await Invitation.findById(links[winner].id)).status).toBe('accepted');
      expect((await Invitation.findById(links[1 - winner].id)).status).toBe('pending');
    }
  });

  test('accepting while creating a workspace of her own: exactly one wins, never two memberships', async () => {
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
      expect((await Invitation.findById(link.id)).status).toBe(accepted.status === 200 ? 'accepted' : 'pending');
    }
  });
});

describe('POST /api/invites/:token/accept: a failed step is undone (no transactions)', () => {
  test('the claim fails: 500, nothing changes, and it can be accepted afterwards', async () => {
    const t = await setup();
    jest.spyOn(Invitation, 'updateOne').mockRejectedValueOnce(new Error('connection reset'));
    expect((await accept(t.link.token, t.access).expect(500)).body).toEqual({ success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(await stateOf(t)).toEqual(untouched);
    jest.restoreAllMocks();
    await accept(t.link.token, t.access).expect(200);
  });

  test('the membership write fails: the claim is undone', async () => {
    const t = await setup();
    jest.spyOn(Membership, 'create').mockRejectedValueOnce(new Error('disk full'));
    await accept(t.link.token, t.access).expect(500);
    expect(await stateOf(t)).toEqual(untouched);
    await accept(t.link.token, t.access).expect(200);
  });

  test('the membership write hits the unique index (a racing request won): 409, the claim is undone', async () => {
    const t = await setup();
    jest.spyOn(Membership, 'create').mockRejectedValueOnce(Object.assign(new Error('E11000 duplicate key'), { code: 11000, keyPattern: { user: 1, workspace: 1 } }));
    expect((await accept(t.link.token, t.access).expect(409)).body).toEqual(ALREADY);
    expect(await stateOf(t)).toEqual(untouched);
  });

  test('the active-workspace write fails: the membership and the claim are undone', async () => {
    const t = await setup();
    jest.spyOn(User, 'updateOne').mockRejectedValueOnce(new Error('connection reset'));
    await accept(t.link.token, t.access).expect(500);
    expect(await stateOf(t)).toEqual(untouched);
    await accept(t.link.token, t.access).expect(200);
  });

  test('another request moves her active workspace mid-way: 409, everything undone, and its value is kept', async () => {
    const t = await setup();
    const manish = await person('Manish');
    const other = await workspaceOf(manish, 'elsewhere');
    const create = Membership.create.bind(Membership);
    jest.spyOn(Membership, 'create').mockImplementationOnce(async (...args) => {
      await User.updateOne({ _id: t.ada._id }, { activeWorkspace: other._id }); // the other request
      return create(...args);
    });
    expect((await accept(t.link.token, t.access).expect(409)).body).toEqual(ALREADY);
    expect(await stateOf(t)).toEqual({ ...untouched, activeWorkspace: String(other._id) });
  });

  test('if removing the membership fails too, the invitation stays accepted beside it and the failure is logged', async () => {
    const t = await setup();
    jest.spyOn(User, 'updateOne').mockRejectedValueOnce(new Error('connection reset'));
    jest.spyOn(Membership, 'deleteOne').mockRejectedValueOnce(new Error('still down'));
    await accept(t.link.token, t.access).expect(500);
    // Never a usable invitation beside the membership it created.
    expect(await stateOf(t)).toEqual({ invitation: 'accepted', activeWorkspace: null, memberships: [[String(t.workspace._id), 'member']] });
    expect(logs.join('\n')).toContain(`Could not undo a failed invitation acceptance (invitation ${t.link.id}): still down`);
  });
});

describe('POST /api/invites/:token/accept: limits and logs', () => {
  test('shares the invitation links\' limit of 20 per IP; then 429, and verification and reset links are unaffected', async () => {
    const t = await setup();
    for (let i = 0; i < 10; i += 1) await request(app).get(`/api/invites/${t.link.token}`).expect(200);
    for (let i = 0; i < 10; i += 1) await accept(createToken(), t.access).expect(404);
    const limited = await accept(t.link.token, t.access);
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({ success: false, message: 'Too many requests. Please try again later.' });
    expect(await stateOf(t)).toEqual(untouched);
    expect((await request(app).post('/api/auth/verify').send({ token: createToken() })).status).not.toBe(429);
    expect((await request(app).post('/api/auth/reset').send({ token: createToken(), password: 'a-new-password-123' })).status).not.toBe(429);
  });

  test('no token or hash in any response or log, on success, refusal or failure', async () => {
    const t = await setup();
    const mimansa = await person('Mimansa');
    const bodies = [];
    bodies.push((await accept(t.link.token, await signIn(mimansa))).body);
    jest.spyOn(Membership, 'create').mockRejectedValueOnce(new Error('disk full'));
    bodies.push((await accept(t.link.token, t.access)).body);
    bodies.push((await accept(t.link.token, t.access)).body);
    bodies.push((await accept(t.link.token, t.access)).body);
    await settle();
    const text = `${JSON.stringify(bodies)}\n${logs.join('\n')}`;
    expect(text).toContain('/api/invites/:token/accept');
    expect(text).not.toContain(t.link.token);
    expect(text).not.toContain(t.link.hash);
  });
});
