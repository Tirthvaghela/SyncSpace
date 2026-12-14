import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Membership, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { badgeFor, supportsTransactions } from '../../src/services/workspaceService.js';
import { useTestDatabase } from '../setup/database.js';

// The in-memory server is standalone, so these tests cover the path without transactions:
// a failed step is undone by hand. workspaceTransactions.test.js covers the other path.
const SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();

const ALREADY = 'You already belong to a workspace.';
const TAKEN = 'That URL is taken. Try another one.';
const HIDDEN = { success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) };
const PRIVATE = /passwordHash|argon2|tokenHash|accessToken|refresh|verified|notificationPreferences|activeWorkspace|owner|__v|_id|createdAt|updatedAt/;

let passwordHash;
let errors;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  errors = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

const person = (first, n, extra = {}) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
  passwordHash, color: `var(--user-${n})`, verified: true, ...extra,
});
async function signIn(user) {
  const response = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);
  return response.body.data.accessToken;
}
const create = (token, body) => {
  const call = request(app).post('/api/workspaces');
  return (token ? call.set('Authorization', `Bearer ${token}`) : call).send(body);
};
const getWorkspace = (token) => request(app).get('/api/workspace').set('Authorization', `Bearer ${token}`);
const counts = async () => ({ workspaces: await Workspace.countDocuments(), memberships: await Membership.countDocuments() });
const activeOf = async (user) => (await User.findById(user._id)).activeWorkspace;
const VALID = { name: 'Acme Design', slug: 'acme-design' };

async function newcomer() {
  const user = await person('Nova', 3);
  return { user, token: await signIn(user) };
}
// Someone else's workspace, already using the URL "team-3".
async function otherTeam() {
  const owner = await person('Tirth', 1);
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  await Membership.create({ user: owner._id, workspace: workspace._id, role: 'owner' });
  await User.updateOne({ _id: owner._id }, { activeWorkspace: workspace._id });
  return { owner, workspace };
}

describe('POST /api/workspaces: who may create', () => {
  test('refuses a request without a valid access token, and creates nothing', async () => {
    for (const token of [null, 'not.a.jwt']) {
      const response = await create(token, VALID);
      expect(response.status).toBe(401);
      expect(response.body).toEqual({ success: false, message: 'Your session has ended. Log in again.' });
    }
    expect(await counts()).toEqual({ workspaces: 0, memberships: 0 });
  });

  test('refuses an unverified account with 403, and creates nothing', async () => {
    const { user, token } = await newcomer();
    await User.updateOne({ _id: user._id }, { verified: false }); // verification withdrawn mid-session
    const response = await create(token, VALID);
    expect(response.status).toBe(403);
    expect(response.body).toEqual({ success: false, message: 'Verify your email before continuing.', data: { unverified: true } });
    expect(await counts()).toEqual({ workspaces: 0, memberships: 0 });
    expect(await activeOf(user)).toBeNull();
  });
});

describe('POST /api/workspaces: creating', () => {
  test('creates the workspace and answers 201 with exactly what the frontend reads', async () => {
    const { token } = await newcomer();
    const response = await create(token, VALID);
    expect(response.status).toBe(201);
    const saved = await Workspace.findOne({ slug: 'acme-design' });
    expect(response.body).toEqual({
      success: true,
      message: 'Workspace created',
      data: { id: String(saved._id), name: 'Acme Design', slug: 'acme-design', badge: 'AD' },
    });
  });

  test('makes the requester the owner, with one owner membership and the new active workspace', async () => {
    const { user, token } = await newcomer();
    const { body } = await create(token, VALID).expect(201);
    const workspace = await Workspace.findById(body.data.id);
    expect(String(workspace.owner)).toBe(String(user._id));
    const memberships = await Membership.find({ workspace: workspace._id });
    expect(memberships.map((m) => [String(m.user), m.role])).toEqual([[String(user._id), 'owner']]);
    expect(String(await activeOf(user))).toBe(body.data.id);
  });

  test('normalizes the name and URL', async () => {
    const { token } = await newcomer();
    const { body } = await create(token, { name: '  Acme \t\n  Design  ', slug: '  ACME-Design ' }).expect(201);
    expect(body.data).toMatchObject({ name: 'Acme Design', slug: 'acme-design' });
  });

  test('ignores owner, badge, role and id sent in the body', async () => {
    const { owner } = await otherTeam();
    const { user, token } = await newcomer();
    const { body } = await create(token, { ...VALID, owner: String(owner._id), badge: 'ZZ', role: 'viewer', id: String(new mongoose.Types.ObjectId()) }).expect(201);
    expect(body.data.badge).toBe('AD');
    expect(String((await Workspace.findById(body.data.id)).owner)).toBe(String(user._id));
    expect((await Membership.findOne({ workspace: body.data.id })).role).toBe('owner');
  });

  test('sends only public workspace fields, never user data, hashes or tokens', async () => {
    const { token } = await newcomer();
    const response = await create(token, VALID).expect(201);
    expect(Object.keys(response.body.data).sort()).toEqual(['badge', 'id', 'name', 'slug']);
    expect(JSON.stringify(response.body)).not.toMatch(PRIVATE);
    expect(JSON.stringify(response.body)).not.toContain('nova@team3.dev');
  });

  test('GET /api/workspace then returns the new workspace, the owner role and the owner as its only member', async () => {
    const { user, token } = await newcomer();
    const { body } = await create(token, VALID).expect(201);
    const response = await getWorkspace(token).expect(200);
    expect(response.body.data).toEqual({
      workspace: body.data,
      role: 'owner',
      members: [{ id: String(user._id), name: 'Nova Test', firstName: 'Nova', initials: 'NT', email: 'nova@team3.dev', color: 'var(--user-3)', role: 'owner' }],
    });
  });

  test('may replace an active workspace reference that leads nowhere', async () => {
    const user = await person('Lost', 5, { activeWorkspace: new mongoose.Types.ObjectId() });
    const { body } = await create(await signIn(user), VALID).expect(201);
    expect(String(await activeOf(user))).toBe(body.data.id);
  });
});

describe('POST /api/workspaces: invalid input', () => {
  const cases = [
    [{ slug: 'acme' }, 'Name your workspace.'],
    [{ name: '', slug: 'acme' }, 'Name your workspace.'],
    [{ name: '   ', slug: 'acme' }, 'Name your workspace.'],
    [{ name: 'a'.repeat(61), slug: 'acme' }, 'Use up to 60 characters for the workspace name.'],
    [{ name: 'Bell\u0007', slug: 'acme' }, 'Use letters, numbers and punctuation in the workspace name.'],
    [{ name: { $gt: '' }, slug: 'acme' }, 'Check the form and try again.'],
    [{ name: ['Acme'], slug: 'acme' }, 'Check the form and try again.'],
    [{ name: 'Acme' }, 'Choose a workspace URL.'],
    [{ name: 'Acme', slug: 42 }, 'Check the form and try again.'],
    [{ name: 'Acme', slug: { $ne: null } }, 'Check the form and try again.'],
    [{ name: 'Acme', slug: 'a'.repeat(41) }, 'Use up to 40 characters for the workspace URL.'],
    ...['', 'has space', 'double--hyphen', '-lead', 'trail-', 'under_score', 'dots.here', 'ünïcode', 'slash/path'].map((slug) => [
      { name: 'Acme', slug }, 'Use lowercase letters, numbers and single hyphens for the workspace URL.',
    ]),
  ];

  test.each(cases)('refuses %j with 400, and creates nothing', async (body, message) => {
    const { user, token } = await newcomer();
    const response = await create(token, body);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ success: false, message });
    expect(await counts()).toEqual({ workspaces: 0, memberships: 0 });
    expect(await activeOf(user)).toBeNull();
  });

  test('accepts the longest name and URL the form allows', async () => {
    const { token } = await newcomer();
    await create(token, { name: 'a'.repeat(60), slug: `${'a'.repeat(19)}-${'b'.repeat(20)}` }).expect(201);
  });
});

describe('POST /api/workspaces: conflicts and repeats', () => {
  test('refuses a URL already in use, in any letter case, and changes nothing', async () => {
    await otherTeam();
    const { user, token } = await newcomer();
    for (const slug of ['team-3', 'TEAM-3', ' Team-3 ']) {
      const response = await create(token, { name: 'Mine', slug });
      expect(response.status).toBe(409);
      expect(response.body).toEqual({ success: false, message: TAKEN });
    }
    expect(await counts()).toEqual({ workspaces: 1, memberships: 1 });
    expect(await activeOf(user)).toBeNull();
  });

  test('never replaces an active workspace: a member is refused with 409', async () => {
    const { owner, workspace } = await otherTeam();
    const response = await create(await signIn(owner), VALID);
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ success: false, message: ALREADY });
    expect(String(await activeOf(owner))).toBe(String(workspace._id));
    expect(await counts()).toEqual({ workspaces: 1, memberships: 1 });
  });

  test('refuses someone who belongs to a workspace even when none is active', async () => {
    const { workspace } = await otherTeam();
    const { user, token } = await newcomer();
    await Membership.create({ user: user._id, workspace: workspace._id, role: 'member' });
    expect((await create(token, VALID)).body).toEqual({ success: false, message: ALREADY });
    expect(await Workspace.countDocuments()).toBe(1);
  });

  test('answers a repeat of a finished request with the same workspace, 200, and creates nothing more', async () => {
    const { token } = await newcomer();
    const first = await create(token, VALID).expect(201);
    const again = await create(token, { name: ' Acme Design ', slug: 'ACME-design' });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ success: true, message: 'OK', data: first.body.data });
    expect(await counts()).toEqual({ workspaces: 1, memberships: 1 });
  });

  test('refuses a second, different workspace from the same person', async () => {
    const { user, token } = await newcomer();
    const first = await create(token, VALID).expect(201);
    for (const body of [{ name: 'Other', slug: 'other' }, { name: 'Renamed', slug: 'acme-design' }]) {
      expect((await create(token, body)).body).toEqual({ success: false, message: ALREADY });
    }
    expect(String(await activeOf(user))).toBe(first.body.data.id);
    expect(await counts()).toEqual({ workspaces: 1, memberships: 1 });
  });

  test('of two overlapping requests for different workspaces, exactly one succeeds', async () => {
    const { user, token } = await newcomer();
    const responses = await Promise.all([create(token, VALID), create(token, { name: 'Second', slug: 'second' })]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    const winner = responses.find((r) => r.status === 201).body.data;
    expect(responses.find((r) => r.status === 409).body.message).toBe(ALREADY);
    expect(await counts()).toEqual({ workspaces: 1, memberships: 1 });
    expect(String(await activeOf(user))).toBe(winner.id);
  });

  test('a double submission of the same form creates one workspace, and every success names it', async () => {
    const { user, token } = await newcomer();
    const responses = await Promise.all([1, 2, 3].map(() => create(token, VALID)));
    expect(responses.every((r) => [200, 201, 409].includes(r.status))).toBe(true);
    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    const ids = new Set(responses.filter((r) => r.status < 300).map((r) => r.body.data.id));
    expect([...ids]).toEqual([String(await activeOf(user))]);
    expect(await counts()).toEqual({ workspaces: 1, memberships: 1 });
  });

  test('when an identical copy finishes first, the URL clash is answered with that workspace', async () => {
    const { user, token } = await newcomer();
    let twin;
    const original = Workspace.create.bind(Workspace);
    // The copy completes all three writes just before this request's own insert.
    jest.spyOn(Workspace, 'create').mockImplementationOnce(async (docs, options) => {
      twin = await original({ ...docs[0] });
      await Membership.create({ user: user._id, workspace: twin._id, role: 'owner' });
      await User.updateOne({ _id: user._id }, { activeWorkspace: twin._id });
      return original(docs, options);
    });
    const response = await create(token, VALID);
    expect(response.status).toBe(200);
    expect(response.body.data.id).toBe(String(twin._id));
    expect(await counts()).toEqual({ workspaces: 1, memberships: 1 });
  });
});

describe('POST /api/workspaces: failures leave nothing behind (no transactions)', () => {
  test('the test database is standalone, so the undo path runs', async () => {
    expect(await supportsTransactions()).toBe(false);
  });

  test('a failed membership write removes the new workspace and hides the details', async () => {
    const { user, token } = await newcomer();
    jest.spyOn(Membership, 'create').mockRejectedValueOnce(new Error('disk full at 10.0.0.5'));
    const response = await create(token, VALID);
    expect(response.status).toBe(500);
    expect(response.body).toEqual(HIDDEN);
    expect(await counts()).toEqual({ workspaces: 0, memberships: 0 });
    expect(await activeOf(user)).toBeNull();
    // The URL is free again, so trying once more works.
    await create(token, VALID).expect(201);
  });

  test('a failed active-workspace write removes the workspace and the membership', async () => {
    const { user, token } = await newcomer();
    jest.spyOn(User, 'updateOne').mockRejectedValueOnce(new Error('connection reset'));
    expect((await create(token, VALID)).body).toEqual(HIDDEN);
    expect(await counts()).toEqual({ workspaces: 0, memberships: 0 });
    expect(await activeOf(user)).toBeNull();
  });

  test('losing the race between the checks and the last write is undone and refused with 409', async () => {
    const { workspace } = await otherTeam();
    const { user, token } = await newcomer();
    const original = Membership.create.bind(Membership);
    // Another request makes a different workspace active while this one is half way.
    jest.spyOn(Membership, 'create').mockImplementationOnce(async (...args) => {
      await User.collection.updateOne({ _id: user._id }, { $set: { activeWorkspace: workspace._id } });
      return original(...args);
    });
    const response = await create(token, VALID);
    expect(response.body).toEqual({ success: false, message: ALREADY });
    expect(String(await activeOf(user))).toBe(String(workspace._id)); // the winner is kept
    expect(await Workspace.exists({ slug: 'acme-design' })).toBeNull();
    expect(await Membership.exists({ user: user._id })).toBeNull();
  });

  test('if the undo itself fails, the original error is still hidden and the leftover is logged', async () => {
    const { token } = await newcomer();
    jest.spyOn(Membership, 'create').mockRejectedValueOnce(new Error('first failure'));
    jest.spyOn(Workspace, 'deleteOne').mockRejectedValueOnce(new Error('second failure'));
    expect((await create(token, VALID)).body).toEqual(HIDDEN);
    const logged = errors.mock.calls.map((args) => String(args[0]?.message ?? args[0]));
    expect(logged).toEqual(expect.arrayContaining([expect.stringMatching(/^Could not undo a failed workspace creation \(workspace [a-f0-9]{24}\): second failure$/), 'Unexpected error: first failure']));
  });

  test('an unexpected database error that is not a URL clash is not reported as one', async () => {
    const { token } = await newcomer();
    jest.spyOn(Workspace, 'create').mockRejectedValueOnce(Object.assign(new Error('E11000 other index'), { code: 11000, keyPattern: { other: 1 } }));
    expect((await create(token, VALID)).body).toEqual(HIDDEN);
  });
});

describe('badgeFor', () => {
  test.each([
    ['Acme Design', 'acme', 'AD'],
    ['acme', 'acme', 'A'],
    ['Team 3 · Weintern', 'team-3', 'T3'],
    ['one two three', 'x', 'OT'],
    ['🚀 rocket club', 'rocket', 'RC'],
    ['日本 チーム', 'nihon', '日チ'],
    ['ßeta', 'beta', 'SS'],
    ['· — !', 'dots', 'D'],
  ])('%s → %s', (name, slug, badge) => {
    expect(badgeFor(name, slug)).toBe(badge);
  });

  test('always fits the Workspace model', async () => {
    for (const name of ['𝐀𝐁 𝐂𝐃', 'ﬀ ﬁ', 'ŉ x', '🚀', 'a b c d']) {
      await new Workspace({ name, slug: 'x', badge: badgeFor(name, 'x'), owner: new mongoose.Types.ObjectId() }).validate();
    }
  });
});
