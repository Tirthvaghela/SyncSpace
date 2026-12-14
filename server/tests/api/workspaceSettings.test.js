import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Membership, MutationRecord, Notification, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { MEMBER_GONE, OWNER_FIXED } from '../../src/services/memberService.js';
import { REUSED } from '../../src/services/mutationRecords.js';
import { useTestDatabase } from '../setup/database.js';

// Settings, workspace (Phase 4): PATCH /api/workspace (rename: owners and admins) and
// POST /api/workspace/owner (transfer to an admin: the owner). The test database is a standalone
// server, so these exercise the path without transactions: every write is conditional, and a failed
// transfer undoes its earlier steps by hand. workspaceSettingsTransactions.test.js runs the same on a
// replica set. Races are forced by running code between the steps.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(60_000);

const fail = (message) => ({ success: false, message });
const NO_PERMISSION = fail("You don't have permission to do that.");
const OWNER_ONLY = fail('Only the workspace owner can transfer ownership.');
const ADMINS_ONLY = fail('Ownership can only go to an admin. Make them an admin first.');
const CHANGED = fail('The workspace or its members changed at the same moment. Try again.');

let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_wsset_${seq}`; };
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
const authed = (call, token) => call.set('Authorization', `Bearer ${token}`);
const api = {
  rename: (token, name, currentName = 'Team 3') => authed(request(app).patch('/api/workspace'), token).send({ name, currentName }),
  patch: (token, body) => authed(request(app).patch('/api/workspace'), token).send(body),
  transfer: (token, userId, clientMutationId = mid()) => authed(request(app).post('/api/workspace/owner'), token).send({ userId, clientMutationId }),
  post: (token, body) => authed(request(app).post('/api/workspace/owner'), token).send(body),
  workspace: (token) => authed(request(app).get('/api/workspace'), token),
  role: (token, userId, role) => authed(request(app).patch(`/api/workspace/members/${userId}`), token).send({ role, clientMutationId: mid() }),
};
const id = (user) => String(user._id);

// Owner, two admins, a member and a Viewer; an outsider who owns another workspace; someone with none.
async function team() {
  const names = ['Tirth', 'Aadarsh', 'Manish', 'Mimansa', 'Vera', 'Olivia', 'Nobody'];
  const [owner, admin, admin2, member, viewer, outsider, lone] = await Promise.all(names.map(person));
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [admin, 'admin'], [admin2, 'admin'], [member, 'member'], [viewer, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const elsewhere = await Workspace.create({ name: 'Elsewhere', slug: 'elsewhere', badge: 'EL', owner: outsider._id });
  await Membership.create({ user: outsider._id, workspace: elsewhere._id, role: 'owner' });
  await User.updateOne({ _id: outsider._id }, { activeWorkspace: elsewhere._id });
  const people = { owner, admin, admin2, member, viewer, outsider, lone };
  const tokens = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([key, user]) => [key, await signIn(user)])));
  return { ...people, workspace, elsewhere, tokens };
}
const roles = async (t) => Object.fromEntries((await Membership.find({ workspace: t.workspace._id })).map((m) => [String(m.user), m.role]));
const ownerOf = async (t) => String((await Workspace.findById(t.workspace._id)).owner);
// Exactly one owner membership, and it is the one the workspace names.
async function expectOneOwner(t, user) {
  const owners = await Membership.find({ workspace: t.workspace._id, role: 'owner' });
  expect(owners.map((m) => String(m.user))).toEqual([id(user)]);
  expect(await ownerOf(t)).toBe(id(user));
}

describe('PATCH /api/workspace (rename)', () => {
  test('the owner and an admin rename it; the badge follows the name and the URL stays', async () => {
    const t = await team();
    const first = await api.rename(t.tokens.owner, 'Weintern Platform').expect(200);
    expect(first.body).toEqual({ success: true, message: 'Workspace updated', data: { id: String(t.workspace._id), name: 'Weintern Platform', slug: 'team-3', badge: 'WP' } });
    const second = await api.rename(t.tokens.admin, '  sync   space ', 'Weintern Platform').expect(200);
    expect(second.body.data).toEqual({ id: String(t.workspace._id), name: 'sync space', slug: 'team-3', badge: 'SS' });
    expect((await api.workspace(t.tokens.member).expect(200)).body.data.workspace).toEqual(second.body.data);
    // Nothing private in the answer.
    expect(JSON.stringify(first.body)).not.toMatch(/owner|createdAt|updatedAt|_id/);
  });

  test('members, Viewers, outsiders and people without a workspace are refused, and the workspace is unchanged', async () => {
    const t = await team();
    expect((await api.rename(t.tokens.member, 'Hijacked').expect(403)).body).toEqual(NO_PERMISSION);
    expect((await api.rename(t.tokens.viewer, 'Hijacked').expect(403)).body).toEqual(NO_PERMISSION);
    expect((await api.rename(t.tokens.lone, 'Hijacked').expect(403)).body).toEqual(fail('Join a workspace first.'));
    // An outsider's request can only ever reach their own workspace.
    expect((await api.rename(t.tokens.outsider, 'Hijacked').expect(409)).body.message).toMatch(/renamed the workspace to "Elsewhere"/);
    expect((await request(app).patch('/api/workspace').send({ name: 'X', currentName: 'Team 3' })).status).toBe(401);
    expect(await Workspace.findById(t.workspace._id).lean()).toMatchObject({ name: 'Team 3', badge: 'T3' });
  });

  test('takes only the name: the badge, URL and owner cannot be set, and names are checked', async () => {
    const t = await team();
    for (const extra of [{ badge: 'ZZ' }, { slug: 'other' }, { owner: id(t.member) }]) {
      expect((await api.patch(t.tokens.owner, { name: 'New', currentName: 'Team 3', ...extra }).expect(400)).body).toEqual(fail('Check the form and try again.'));
    }
    expect((await api.patch(t.tokens.owner, { name: 'New' }).expect(400)).body).toEqual(fail('Check the form and try again.'));
    expect((await api.rename(t.tokens.owner, '   ').expect(400)).body).toEqual(fail('Name your workspace.'));
    expect((await api.rename(t.tokens.owner, 'x'.repeat(61)).expect(400)).body).toEqual(fail('Use up to 60 characters for the workspace name.'));
    expect((await api.rename(t.tokens.owner, 'Bad\u0007name').expect(400)).body).toEqual(fail('Use letters, numbers and punctuation in the workspace name.'));
    expect((await api.rename(t.tokens.owner, { $ne: 1 }).expect(400)).body).toEqual(fail('Check the form and try again.'));
    expect(await Workspace.findById(t.workspace._id).lean()).toMatchObject({ name: 'Team 3', badge: 'T3', slug: 'team-3' });
  });

  test('a rename made meanwhile is not overwritten; the same name again changes nothing', async () => {
    const t = await team();
    await api.rename(t.tokens.admin, 'Renamed By Aadarsh').expect(200);
    const stale = await api.rename(t.tokens.owner, 'Renamed By Tirth', 'Team 3').expect(409);
    expect(stale.body).toEqual(fail('Someone renamed the workspace to "Renamed By Aadarsh" meanwhile. Check the name and try again.'));
    expect((await Workspace.findById(t.workspace._id)).name).toBe('Renamed By Aadarsh');
    // A repeat of a rename that already happened (from a stale name) is a success that changes nothing.
    expect((await api.rename(t.tokens.admin, 'Renamed By Aadarsh', 'Team 3').expect(200)).body.data.name).toBe('Renamed By Aadarsh');
  });

  test('two renames at once from the same name: one wins, the other is refused', async () => {
    const t = await team();
    const [a, b] = await Promise.all([api.rename(t.tokens.owner, 'Name A'), api.rename(t.tokens.admin, 'Name B')]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? 'Name A' : 'Name B';
    expect((await Workspace.findById(t.workspace._id)).name).toBe(winner);
  });

  test('the role is checked again at the point of writing: an admin demoted meanwhile changes nothing', async () => {
    const t = await team();
    const original = Workspace.findOneAndUpdate.bind(Workspace);
    jest.spyOn(Workspace, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      await Membership.updateOne({ workspace: t.workspace._id, user: t.admin._id }, { role: 'member' }); // the owner demotes them now
      return result;
    });
    expect((await api.rename(t.tokens.admin, 'Too Late').expect(403)).body).toEqual(NO_PERMISSION);
    expect(await Workspace.findById(t.workspace._id).lean()).toMatchObject({ name: 'Team 3', badge: 'T3' });
  });
});

describe('POST /api/workspace/owner (transfer)', () => {
  test('the owner makes an admin the owner and becomes an admin; all three records change; the new owner is told', async () => {
    const t = await team();
    const response = await api.transfer(t.tokens.owner, id(t.admin)).expect(200);
    expect(response.body).toEqual({
      success: true,
      message: 'Ownership transferred',
      data: {
        owner: { id: id(t.admin), name: 'Aadarsh Test', firstName: 'Aadarsh', initials: 'AT', email: t.admin.email, color: t.admin.color, role: 'owner' },
        previousOwner: { id: id(t.owner), name: 'Tirth Test', firstName: 'Tirth', initials: 'TT', email: t.owner.email, color: t.owner.color, role: 'admin' },
      },
    });
    await expectOneOwner(t, t.admin);
    expect(await roles(t)).toEqual({ [id(t.owner)]: 'admin', [id(t.admin)]: 'owner', [id(t.admin2)]: 'admin', [id(t.member)]: 'member', [id(t.viewer)]: 'viewer' });
    const { role, members } = (await api.workspace(t.tokens.owner).expect(200)).body.data;
    expect(role).toBe('admin');
    expect(members.find((m) => m.id === id(t.admin)).role).toBe('owner');
    expect(await Notification.find({}, { recipient: 1, type: 1, text: 1, _id: 0 }).lean()).toEqual([{ recipient: t.admin._id, type: 'role', text: 'made you the owner of Team 3' }]);
    // The previous owner can no longer transfer; the new one can, back again.
    expect((await api.transfer(t.tokens.owner, id(t.admin2)).expect(403)).body).toEqual(OWNER_ONLY);
    await api.transfer(t.tokens.admin, id(t.owner)).expect(200);
    await expectOneOwner(t, t.owner);
  });

  test('only the owner may transfer: admins, members, Viewers, outsiders and people without a workspace are refused', async () => {
    const t = await team();
    for (const key of ['admin', 'member', 'viewer']) expect((await api.transfer(t.tokens[key], id(t.admin2)).expect(403)).body).toEqual(OWNER_ONLY);
    expect((await api.transfer(t.tokens.admin, id(t.admin)).expect(403)).body).toEqual(OWNER_ONLY); // not even to themselves
    expect((await api.transfer(t.tokens.lone, id(t.admin)).expect(403)).body).toEqual(fail('Join a workspace first.'));
    // An outsider owns another workspace: our admin is not a member of it.
    expect((await api.transfer(t.tokens.outsider, id(t.admin)).expect(404)).body).toEqual(fail(MEMBER_GONE));
    expect((await request(app).post('/api/workspace/owner').send({ userId: id(t.admin), clientMutationId: mid() })).status).toBe(401);
    await expectOneOwner(t, t.owner);
    expect(await MutationRecord.countDocuments()).toBe(0);
  });

  test('only to an admin of this workspace: not to a member, a Viewer, yourself, someone removed or a stranger', async () => {
    const t = await team();
    expect((await api.transfer(t.tokens.owner, id(t.member)).expect(409)).body).toEqual(ADMINS_ONLY);
    expect((await api.transfer(t.tokens.owner, id(t.viewer)).expect(409)).body).toEqual(ADMINS_ONLY);
    expect((await api.transfer(t.tokens.owner, id(t.owner)).expect(400)).body).toEqual(fail('You already own this workspace.'));
    expect((await api.transfer(t.tokens.owner, id(t.outsider)).expect(404)).body).toEqual(fail(MEMBER_GONE));
    expect((await api.transfer(t.tokens.owner, 'f'.repeat(24)).expect(404)).body).toEqual(fail(MEMBER_GONE));
    await Membership.deleteOne({ workspace: t.workspace._id, user: t.admin2._id }); // removed
    expect((await api.transfer(t.tokens.owner, id(t.admin2)).expect(404)).body).toEqual(fail(MEMBER_GONE));
    await expectOneOwner(t, t.owner);
  });

  test('checks the body: an id, a clientMutationId and nothing else', async () => {
    const t = await team();
    expect((await api.post(t.tokens.owner, { userId: id(t.admin) }).expect(400)).body).toEqual(fail('Every change needs a valid clientMutationId.'));
    expect((await api.post(t.tokens.owner, { userId: 'nope', clientMutationId: mid() }).expect(400)).body).toEqual(fail('Choose an admin to make the owner.'));
    expect((await api.post(t.tokens.owner, { userId: id(t.admin), clientMutationId: mid(), role: 'owner' }).expect(400)).body).toEqual(fail('Check the form and try again.'));
    await expectOneOwner(t, t.owner);
  });

  test('a repeat gets the first answer and changes nothing more; a reused id with another body is refused', async () => {
    const t = await team();
    const clientMutationId = mid();
    const first = await api.transfer(t.tokens.owner, id(t.admin), clientMutationId).expect(200);
    const again = await api.transfer(t.tokens.owner, id(t.admin), clientMutationId).expect(200);
    expect(again.body).toEqual(first.body);
    expect(await Notification.countDocuments()).toBe(1);
    await expectOneOwner(t, t.admin);
    expect((await api.transfer(t.tokens.owner, id(t.admin2), clientMutationId).expect(409)).body).toEqual(fail(REUSED));
    await expectOneOwner(t, t.admin);
  });

  test('two transfers at once: one wins, and there is still exactly one owner', async () => {
    const t = await team();
    const [a, b] = await Promise.all([api.transfer(t.tokens.owner, id(t.admin)), api.transfer(t.tokens.owner, id(t.admin2))]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? t.admin : t.admin2;
    await expectOneOwner(t, winner);
    expect((await roles(t))[id(t.owner)]).toBe('admin');
  });

  test('the target demoted between the steps: refused, and the earlier steps are undone', async () => {
    const t = await team();
    const original = Workspace.findOneAndUpdate.bind(Workspace);
    jest.spyOn(Workspace, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      await Membership.updateOne({ workspace: t.workspace._id, user: t.admin._id }, { role: 'member' }); // demoted at this moment
      return result;
    });
    expect((await api.transfer(t.tokens.owner, id(t.admin)).expect(409)).body).toEqual(ADMINS_ONLY);
    await expectOneOwner(t, t.owner);
    expect((await roles(t))[id(t.admin)]).toBe('member');
    expect(await Notification.countDocuments()).toBe(0);
  });

  test('a failure after every role has changed puts all three records back, and the same request can be sent again', async () => {
    const t = await team();
    jest.spyOn(Notification, 'create').mockRejectedValueOnce(new Error('database went away'));
    const clientMutationId = mid();
    expect((await api.transfer(t.tokens.owner, id(t.admin), clientMutationId)).status).toBe(500);
    await expectOneOwner(t, t.owner);
    expect((await roles(t))[id(t.admin)]).toBe('admin');
    expect(await MutationRecord.countDocuments({ clientMutationId })).toBe(0);
    await api.transfer(t.tokens.owner, id(t.admin), clientMutationId).expect(200);
    await expectOneOwner(t, t.admin);
  });

  test('the member routes still never change or remove the owner, whoever it now is', async () => {
    const t = await team();
    await api.transfer(t.tokens.owner, id(t.admin)).expect(200);
    expect((await api.role(t.tokens.owner, id(t.admin), 'member').expect(403)).body).toEqual(fail(OWNER_FIXED));
    // The new owner manages the previous one like any admin.
    await api.role(t.tokens.admin, id(t.owner), 'member').expect(200);
    await expectOneOwner(t, t.admin);
  });
});
