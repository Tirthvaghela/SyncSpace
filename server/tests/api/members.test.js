import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, Counter, List, Membership, MutationRecord, Notification, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { ADMINS_BY_OWNER, CHANGED_MEANWHILE, MEMBER_GONE, OWN_ROLE, OWNER_FIXED, OWNER_STAYS } from '../../src/services/memberService.js';
import { REUSED } from '../../src/services/mutationRecords.js';
import { useTestDatabase } from '../setup/database.js';

// PATCH and DELETE /api/workspace/members/:userId: changing a member's role, removing a member and
// leaving. The test database is a standalone server, so failed writes are undone by hand
// (memberTransactions.test.js covers transactions). Races are forced with barriers.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(30_000);

const fail = (message) => ({ success: false, message });
const NO_PERMISSION = fail("You don't have permission to do that.");
const NO_WORKSPACE = fail('Join a workspace first.');
const OK_NULL = { success: true, message: 'OK', data: null };

let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_member_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

let colour = 0;
const person = (first) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}${colour}@team3.dev`,
  passwordHash, color: `var(--user-${(colour++ % 8) + 1})`, verified: true,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const authed = (call, token) => (token ? call.set('Authorization', `Bearer ${token}`) : call);
const api = {
  role: (token, userId, role, clientMutationId = mid()) => authed(request(app).patch(`/api/workspace/members/${userId}`), token).send({ role, clientMutationId }),
  patch: (token, userId, body) => authed(request(app).patch(`/api/workspace/members/${userId}`), token).send(body),
  remove: (token, userId, clientMutationId = mid()) => authed(request(app).delete(`/api/workspace/members/${userId}`), token).send({ clientMutationId }),
  workspace: (token) => authed(request(app).get('/api/workspace'), token),
  board: (token, id) => authed(request(app).get(`/api/boards/${id}`), token),
  addCard: (token, boardId, listId) => authed(request(app).post(`/api/boards/${boardId}/cards`), token).send({ listId, title: 'Card', position: 1, clientMutationId: mid() }),
  inbox: (token) => authed(request(app).get('/api/notifications'), token),
};
const id = (user) => String(user._id);
const send = (call) => call.then((response) => response);
const roleOf = async (t, user) => (await Membership.findOne({ workspace: t.workspace._id, user: user._id }))?.role ?? null;

// Pauses the next call of target[method] once, until release(); `reached` says it was called.
function pauseNext(target, method) {
  const original = target[method].bind(target);
  let release;
  let arrive;
  const gate = new Promise((resolve) => { release = resolve; });
  const reached = new Promise((resolve) => { arrive = resolve; });
  jest.spyOn(target, method).mockImplementationOnce(async (...args) => { arrive(); await gate; return original(...args); });
  return { reached, release };
}

// Owner, two admins, two members and a Viewer in one workspace (a board shared with the Viewer);
// an outsider who owns another workspace with a member of their own.
async function team() {
  const names = ['Tirth', 'Aadarsh', 'Manish', 'Mimansa', 'Priyanka', 'Vera', 'Olivia', 'Oscar'];
  const [owner, admin, admin2, member, member2, viewer, outsider, outsiderMember] = await Promise.all(names.map(person));
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [admin, 'admin'], [admin2, 'admin'], [member, 'member'], [member2, 'member'], [viewer, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const elsewhere = await Workspace.create({ name: 'Elsewhere', slug: 'elsewhere', badge: 'EL', owner: outsider._id });
  for (const [user, role] of [[outsider, 'owner'], [outsiderMember, 'member']]) {
    await Membership.create({ user: user._id, workspace: elsewhere._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: elsewhere._id });
  }
  const board = await Board.create({ workspace: workspace._id, name: 'Sprint', viewers: [viewer._id] });
  const list = await List.create({ board: board._id, name: 'To do', position: 1 });
  const people = { owner, admin, admin2, member, member2, viewer, outsider, outsiderMember };
  const tokens = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([key, user]) => [key, await signIn(user)])));
  return { ...people, workspace, elsewhere, board, list, tokens };
}

// ---------------------------------------------------------------------------------------------

describe('PATCH /api/workspace/members/:userId (role)', () => {
  test('the owner changes roles both ways; the answer is the member as GET /api/workspace lists them', async () => {
    const t = await team();
    const { body } = await api.role(t.tokens.owner, id(t.member), 'admin').expect(200);
    expect(body).toEqual({
      success: true, message: 'OK',
      data: { member: { id: id(t.member), name: 'Mimansa Test', firstName: 'Mimansa', initials: 'MT', email: t.member.email, color: t.member.color, role: 'admin' } },
    });
    expect(JSON.stringify(body)).not.toMatch(/passwordHash|notificationPreferences|_id|__v/);
    expect((await api.workspace(t.tokens.owner)).body.data.members.find((m) => m.id === id(t.member)).role).toBe('admin');
    await api.role(t.tokens.owner, id(t.member), 'viewer').expect(200);
    await api.role(t.tokens.owner, id(t.admin), 'member').expect(200);
    await api.role(t.tokens.owner, id(t.viewer), 'admin').expect(200);
    expect([await roleOf(t, t.member), await roleOf(t, t.admin), await roleOf(t, t.viewer)]).toEqual(['viewer', 'member', 'admin']);
  });

  test('an admin manages members and viewers only, and never grants admin', async () => {
    const t = await team();
    await api.role(t.tokens.admin, id(t.member), 'viewer').expect(200);
    await api.role(t.tokens.admin, id(t.viewer), 'member').expect(200);
    expect((await api.role(t.tokens.admin, id(t.member2), 'admin').expect(403)).body).toEqual(fail(ADMINS_BY_OWNER));
    expect((await api.role(t.tokens.admin, id(t.admin2), 'member').expect(403)).body).toEqual(fail(ADMINS_BY_OWNER));
    expect((await api.role(t.tokens.admin, id(t.owner), 'member').expect(403)).body).toEqual(fail(OWNER_FIXED));
    expect([await roleOf(t, t.member2), await roleOf(t, t.admin2), await roleOf(t, t.owner)]).toEqual(['member', 'admin', 'owner']);
  });

  test('members and viewers change nobody, themselves included', async () => {
    const t = await team();
    for (const who of ['member', 'viewer']) {
      for (const target of [t.member2, t.viewer, t.member, t.admin]) {
        expect((await api.role(t.tokens[who], id(target), 'admin').expect(403)).body).toEqual(NO_PERMISSION);
      }
    }
    expect([await roleOf(t, t.member), await roleOf(t, t.viewer)]).toEqual(['member', 'viewer']);
  });

  test('nobody changes their own role; the owner role is never given or taken', async () => {
    const t = await team();
    expect((await api.role(t.tokens.owner, id(t.owner), 'admin').expect(403)).body).toEqual(fail(OWN_ROLE));
    expect((await api.role(t.tokens.admin, id(t.admin), 'member').expect(403)).body).toEqual(fail(OWN_ROLE));
    expect((await api.role(t.tokens.admin, id(t.admin), 'admin').expect(403)).body).toEqual(fail(OWN_ROLE));
    expect((await api.role(t.tokens.owner, id(t.member), 'owner').expect(400)).body).toEqual(fail('Choose admin, member or viewer.'));
    expect(await Membership.countDocuments({ workspace: t.workspace._id, role: 'owner' })).toBe(1);
  });

  test('another workspace\'s member, an unknown id and a malformed one are all 404', async () => {
    const t = await team();
    expect((await api.role(t.tokens.owner, id(t.outsiderMember), 'viewer').expect(404)).body).toEqual(fail(MEMBER_GONE));
    expect((await api.role(t.tokens.outsider, id(t.member), 'viewer').expect(404)).body).toEqual(fail(MEMBER_GONE));
    expect((await api.role(t.tokens.owner, 'a'.repeat(24), 'viewer').expect(404)).body).toEqual(fail(MEMBER_GONE));
    expect((await api.role(t.tokens.owner, 'not-an-id', 'viewer').expect(404)).body).toEqual(fail(MEMBER_GONE));
    expect(await roleOf(t, t.member)).toBe('member');
    expect((await Membership.findOne({ user: t.outsiderMember._id })).role).toBe('member');
  });

  test('bodies are checked: role values, unknown fields, the mutation id', async () => {
    const t = await team();
    for (const role of ['owner', 'superadmin', 'Admin', '', 5, null, ['admin']]) {
      expect((await api.role(t.tokens.owner, id(t.member), role).expect(400)).body).toEqual(fail('Choose admin, member or viewer.'));
    }
    expect((await api.patch(t.tokens.owner, id(t.member), { clientMutationId: mid() }).expect(400)).body).toEqual(fail('Choose admin, member or viewer.'));
    expect((await api.patch(t.tokens.owner, id(t.member), { role: 'viewer', clientMutationId: mid(), userId: id(t.owner) }).expect(400)).body).toEqual(fail('Unsupported field: userId.'));
    expect((await api.patch(t.tokens.owner, id(t.member), { role: 'viewer' }).expect(400)).body).toEqual(fail('Every change needs a valid clientMutationId.'));
    expect(await roleOf(t, t.member)).toBe('member');
  });

  test('needs a session (401), a verified account (403) and a workspace (403)', async () => {
    const t = await team();
    await api.role(null, id(t.member), 'viewer').expect(401);
    await User.updateOne({ _id: t.admin._id }, { verified: false });
    expect((await api.role(t.tokens.admin, id(t.member), 'viewer').expect(403)).body.data).toEqual({ unverified: true });
    const loner = await person('Loner');
    expect((await api.role(await signIn(loner), id(t.member), 'viewer').expect(403)).body).toEqual(NO_WORKSPACE);
  });

  test('the new role applies to the very next request', async () => {
    const t = await team();
    await api.addCard(t.tokens.member, String(t.board._id), String(t.list._id)).expect(201);
    await api.role(t.tokens.owner, id(t.member), 'viewer').expect(200);
    expect((await api.addCard(t.tokens.member, String(t.board._id), String(t.list._id)).expect(403)).body).toEqual(NO_PERMISSION);
    expect((await api.board(t.tokens.member, String(t.board._id)).expect(403)).body).toEqual(NO_PERMISSION); // not shared with them
    await api.role(t.tokens.owner, id(t.member), 'member').expect(200);
    await api.addCard(t.tokens.member, String(t.board._id), String(t.list._id)).expect(201);
    // Made an admin: may now manage members.
    await api.role(t.tokens.member, id(t.viewer), 'member').expect(403);
    await api.role(t.tokens.owner, id(t.member), 'admin').expect(200);
    await api.role(t.tokens.member, id(t.viewer), 'member').expect(200);
  });

  test('the member is told "changed your role to …", if their preference allows; the same role again changes and tells nothing', async () => {
    const t = await team();
    await api.role(t.tokens.owner, id(t.member), 'admin').expect(200);
    expect((await api.inbox(t.tokens.member)).body.data.map((n) => [n.type, n.actorId, n.boardId, n.text])).toEqual([['role', id(t.owner), null, 'changed your role to Admin']]);
    const { body } = await api.role(t.tokens.owner, id(t.member), 'admin').expect(200);
    expect(body.data.member.role).toBe('admin');
    expect(await Notification.countDocuments()).toBe(1);
    await User.updateOne({ _id: t.member2._id }, { 'notificationPreferences.role.inApp': false });
    await api.role(t.tokens.owner, id(t.member2), 'viewer').expect(200);
    expect(await Notification.countDocuments({ recipient: t.member2._id })).toBe(0);
  });

  test('repeats: the same request gets the first answer and tells nobody again; another body is 409; access is checked again', async () => {
    const t = await team();
    const clientMutationId = mid();
    const first = (await api.role(t.tokens.admin, id(t.member), 'viewer', clientMutationId).expect(200)).body;
    expect((await api.role(t.tokens.admin, id(t.member), 'viewer', clientMutationId).expect(200)).body).toEqual(first);
    expect(await Notification.countDocuments()).toBe(1);
    expect((await api.role(t.tokens.admin, id(t.member), 'member', clientMutationId).expect(409)).body).toEqual(fail(REUSED));
    await api.role(t.tokens.owner, id(t.admin), 'member').expect(200);
    expect((await api.role(t.tokens.admin, id(t.member), 'viewer', clientMutationId).expect(403)).body).toEqual(NO_PERMISSION);
  });
});

// ---------------------------------------------------------------------------------------------

describe('DELETE /api/workspace/members/:userId (remove, leave)', () => {
  test('the owner removes a member: membership gone, account and their work kept, access gone at once', async () => {
    const t = await team();
    const card = (await api.addCard(t.tokens.member, String(t.board._id), String(t.list._id)).expect(201)).body.data.card;
    expect((await api.remove(t.tokens.owner, id(t.member)).expect(200)).body).toEqual(OK_NULL);
    expect(await Membership.exists({ user: t.member._id })).toBeNull();
    expect(await User.exists({ _id: t.member._id })).toBeTruthy();
    // The card, their assignment to it and its activity stay.
    expect((await Card.findOne({ displayId: card.id })).assignees.map(String)).toEqual([id(t.member)]);
    // The same access token: no workspace any more.
    expect((await api.workspace(t.tokens.member).expect(200)).body.data).toEqual({ workspace: null, role: null, members: [] });
    expect((await api.board(t.tokens.member, String(t.board._id)).expect(403)).body).toEqual(NO_WORKSPACE);
    expect((await api.addCard(t.tokens.member, String(t.board._id), String(t.list._id)).expect(403)).body).toEqual(NO_WORKSPACE);
    // Told, by a notification about no board, which they can still read.
    expect((await api.inbox(t.tokens.member)).body.data.map((n) => [n.type, n.actorId, n.text])).toEqual([['role', id(t.owner), 'removed you from Team 3']]);
    expect((await api.workspace(t.tokens.owner)).body.data.members.map((m) => m.id)).not.toContain(id(t.member));
    // They may start over: a workspace of their own.
    await authed(request(app).post('/api/workspaces'), t.tokens.member).send({ name: 'Fresh', slug: 'fresh' }).expect(201);
  });

  test('a removed Viewer loses the boards shared with them', async () => {
    const t = await team();
    await api.remove(t.tokens.admin, id(t.viewer)).expect(200);
    expect((await Board.findById(t.board._id)).viewers).toEqual([]);
  });

  test('who may remove whom', async () => {
    const t = await team();
    expect((await api.remove(t.tokens.admin, id(t.admin2)).expect(403)).body).toEqual(fail(ADMINS_BY_OWNER));
    expect((await api.remove(t.tokens.admin, id(t.owner)).expect(403)).body).toEqual(fail(OWNER_FIXED));
    expect((await api.remove(t.tokens.owner, id(t.owner)).expect(403)).body).toEqual(fail(OWNER_STAYS));
    for (const who of ['member', 'viewer']) expect((await api.remove(t.tokens[who], id(t.member2)).expect(403)).body).toEqual(NO_PERMISSION);
    expect((await api.remove(t.tokens.outsider, id(t.member)).expect(404)).body).toEqual(fail(MEMBER_GONE));
    expect((await api.remove(t.tokens.owner, id(t.outsiderMember)).expect(404)).body).toEqual(fail(MEMBER_GONE));
    expect(await Membership.countDocuments({ workspace: t.workspace._id })).toBe(6);
    await api.remove(t.tokens.admin, id(t.member2)).expect(200);
    await api.remove(t.tokens.owner, id(t.admin2)).expect(200);
    expect(await Membership.countDocuments({ workspace: t.workspace._id })).toBe(4);
  });

  test('anyone but the owner may leave; leaving tells nobody', async () => {
    const t = await team();
    for (const who of ['member', 'viewer', 'admin']) {
      expect((await api.remove(t.tokens[who], id(t[who])).expect(200)).body).toEqual(OK_NULL);
      expect(await Membership.exists({ user: t[who]._id })).toBeNull();
    }
    expect(await Notification.countDocuments()).toBe(0);
    expect((await Board.findById(t.board._id)).viewers).toEqual([]);
  });

  test('repeats: a repeated removal or leave gets its first answer even though the member is gone', async () => {
    const t = await team();
    const removal = mid();
    await api.remove(t.tokens.owner, id(t.member), removal).expect(200);
    expect((await api.remove(t.tokens.owner, id(t.member), removal).expect(200)).body).toEqual(OK_NULL);
    expect((await api.remove(t.tokens.owner, id(t.member)).expect(404)).body).toEqual(fail(MEMBER_GONE));
    expect(await Notification.countDocuments()).toBe(1);
    const leave = mid();
    await api.remove(t.tokens.viewer, id(t.viewer), leave).expect(200);
    expect((await api.remove(t.tokens.viewer, id(t.viewer), leave).expect(200)).body).toEqual(OK_NULL);
  });

  test('a malformed body is refused and removes nobody', async () => {
    const t = await team();
    await authed(request(app).delete(`/api/workspace/members/${id(t.member)}`), t.tokens.owner).send({}).expect(400);
    await authed(request(app).delete(`/api/workspace/members/${id(t.member)}`), t.tokens.owner).send({ clientMutationId: mid(), hard: true }).expect(400);
    expect(await roleOf(t, t.member)).toBe('member');
  });
});

// ---------------------------------------------------------------------------------------------

describe('at the same moment (standalone)', () => {
  test('two role changes of one member: the second to write finds the role changed and gets 409', async () => {
    const t = await team();
    const first = pauseNext(Membership, 'findOneAndUpdate');
    const owner = send(api.role(t.tokens.owner, id(t.member), 'admin'));
    await first.reached; // checked "member", about to write
    await api.role(t.tokens.admin, id(t.member), 'viewer').expect(200);
    first.release();
    expect((await owner).body).toEqual(fail(CHANGED_MEANWHILE));
    expect(await roleOf(t, t.member)).toBe('viewer');
    expect((await Notification.find().lean()).map((n) => n.text)).toEqual(['changed your role to Viewer']);
  });

  test('two removals of one member: one succeeds, the other finds them gone (404)', async () => {
    const t = await team();
    const first = pauseNext(Membership, 'findOneAndDelete');
    const owner = send(api.remove(t.tokens.owner, id(t.member)));
    await first.reached;
    await api.remove(t.tokens.admin, id(t.member)).expect(200);
    first.release();
    expect((await owner).body).toEqual(fail(MEMBER_GONE));
    expect(await Notification.countDocuments()).toBe(1);
  });

  test('a member promoted to admin while an admin removes them: the removal finds the role changed (409), so no admin removes an admin', async () => {
    const t = await team();
    const removal = pauseNext(Membership, 'findOneAndDelete');
    const admin = send(api.remove(t.tokens.admin, id(t.member)));
    await removal.reached; // checked "member", about to remove
    await api.role(t.tokens.owner, id(t.member), 'admin').expect(200);
    removal.release();
    expect((await admin).body).toEqual(fail(CHANGED_MEANWHILE));
    expect(await roleOf(t, t.member)).toBe('admin');
  });

  test('an admin demoted while removing someone: the removal is refused and undone', async () => {
    const t = await team();
    const before = await Membership.findOne({ user: t.viewer._id }).lean();
    const removal = pauseNext(Membership, 'findOneAndDelete');
    const admin = send(api.remove(t.tokens.admin, id(t.viewer)));
    await removal.reached;
    await api.role(t.tokens.owner, id(t.admin), 'member').expect(200);
    removal.release();
    expect((await admin).body).toEqual(NO_PERMISSION);
    expect(await Membership.findOne({ user: t.viewer._id }).lean()).toEqual(before);
    expect((await Board.findById(t.board._id)).viewers.map(String)).toEqual([id(t.viewer)]);
    expect(await Notification.countDocuments({ recipient: t.viewer._id })).toBe(0);
  });

  test('a card being added while its author is removed finishes (it was allowed when it began); nothing after that is', async () => {
    const t = await team();
    const card = pauseNext(Counter, 'next');
    const adding = send(api.addCard(t.tokens.member, String(t.board._id), String(t.list._id)));
    await card.reached; // access already checked
    await api.remove(t.tokens.owner, id(t.member)).expect(200);
    card.release();
    expect((await adding).status).toBe(201);
    await api.addCard(t.tokens.member, String(t.board._id), String(t.list._id)).expect(403);
    await api.board(t.tokens.member, String(t.board._id)).expect(403);
  });
});

describe('a failed write leaves nothing behind (standalone: undone by hand)', () => {
  test('a removal failing at the end puts the membership and the shared boards back, and tells nobody; a retry works', async () => {
    const t = await team();
    const before = await Membership.findOne({ user: t.viewer._id }).lean();
    const clientMutationId = mid();
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
    expect((await api.remove(t.tokens.owner, id(t.viewer), clientMutationId).expect(500)).body).toEqual({ ...fail('Internal server error'), requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(await Membership.findOne({ user: t.viewer._id }).lean()).toEqual(before);
    expect((await Board.findById(t.board._id)).viewers.map(String)).toEqual([id(t.viewer)]);
    expect(await Notification.countDocuments()).toBe(0);
    expect(await MutationRecord.countDocuments({ clientMutationId })).toBe(0);
    await api.remove(t.tokens.owner, id(t.viewer), clientMutationId).expect(200);
    expect(await Notification.countDocuments()).toBe(1);
  });

  test('a role change failing at the end is undone, unless someone changed the role since', async () => {
    const t = await team();
    jest.spyOn(Notification, 'create').mockRejectedValueOnce(new Error('disk full'));
    await api.role(t.tokens.owner, id(t.member), 'admin').expect(500);
    expect(await roleOf(t, t.member)).toBe('member');
    jest.spyOn(MutationRecord, 'updateOne').mockImplementationOnce(async () => {
      await Membership.updateOne({ user: t.member._id }, { role: 'viewer' }); // a later change
      throw new Error('disk full');
    });
    await api.role(t.tokens.owner, id(t.member), 'admin').expect(500);
    expect(await roleOf(t, t.member)).toBe('viewer');
    expect(await Notification.countDocuments()).toBe(0);
  });
});
