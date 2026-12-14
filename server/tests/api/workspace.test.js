import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { Membership, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { useTestDatabase } from '../setup/database.js';

const SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();

let passwordHash;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => { await Promise.all(rateLimitStores.map((store) => store.resetAll())); });

const PRIVATE = /passwordHash|argon2|tokenHash|verified|notificationPreferences|activeWorkspace|__v|createdAt|updatedAt/;
const person = (first, last, n, extra = {}) => User.create({
  name: `${first} ${last}`, firstName: first, initials: `${first[0]}${last[0]}`, email: `${first.toLowerCase()}@team3.dev`,
  passwordHash, color: `var(--user-${n})`, verified: true, ...extra,
});
async function signIn(user) {
  const response = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);
  return response.body.data.accessToken;
}
const getWorkspace = (token) => {
  const call = request(app).get('/api/workspace');
  return token ? call.set('Authorization', `Bearer ${token}`) : call;
};

async function team() {
  const tirth = await person('Tirth', 'Vaghela', 1);
  const mimansa = await person('Mimansa', 'Patle', 4);
  const priyanka = await person('Priyanka', 'Awachar', 2);
  const workspace = await Workspace.create({ name: 'Team 3 · Weintern', slug: 'team-3', badge: 'T3', owner: tirth._id });
  await Membership.create({ user: tirth._id, workspace: workspace._id, role: 'owner' });
  await Membership.create({ user: mimansa._id, workspace: workspace._id, role: 'member' });
  await Membership.create({ user: priyanka._id, workspace: workspace._id, role: 'viewer' });
  await User.updateMany({}, { activeWorkspace: workspace._id });
  return { tirth, mimansa, priyanka, workspace };
}

describe('GET /api/workspace', () => {
  test('refuses a request without a valid access token, in the usual 401 shape', async () => {
    for (const token of [null, 'not.a.jwt', jwt.sign({ sid: 'x' }, SECRET, { subject: '0123456789abcdef01234567', issuer: 'syncspace-api', audience: 'syncspace-web', expiresIn: 60 })]) {
      const response = await getWorkspace(token);
      expect(response.status).toBe(401);
      expect(response.body).toEqual({ success: false, message: 'Your session has ended. Log in again.' });
    }
  });

  test('returns nulls for someone with no workspace, so the frontend opens onboarding', async () => {
    const token = await signIn(await person('New', 'Person', 3));
    const response = await getWorkspace(token);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, message: 'OK', data: { workspace: null, role: null, members: [] } });
  });

  test('returns the active workspace, the role and every member', async () => {
    const { mimansa, tirth, priyanka, workspace } = await team();
    const response = await getWorkspace(await signIn(mimansa));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      message: 'OK',
      data: {
        workspace: { id: String(workspace._id), name: 'Team 3 · Weintern', slug: 'team-3', badge: 'T3' },
        role: 'member',
        members: [
          { id: String(tirth._id), name: 'Tirth Vaghela', firstName: 'Tirth', initials: 'TV', email: 'tirth@team3.dev', color: 'var(--user-1)', role: 'owner' },
          { id: String(mimansa._id), name: 'Mimansa Patle', firstName: 'Mimansa', initials: 'MP', email: 'mimansa@team3.dev', color: 'var(--user-4)', role: 'member' },
          { id: String(priyanka._id), name: 'Priyanka Awachar', firstName: 'Priyanka', initials: 'PA', email: 'priyanka@team3.dev', color: 'var(--user-2)', role: 'viewer' },
        ],
      },
    });
  });

  test('gives each person their own role', async () => {
    const { tirth, priyanka } = await team();
    expect((await getWorkspace(await signIn(tirth))).body.data.role).toBe('owner');
    expect((await getWorkspace(await signIn(priyanka))).body.data.role).toBe('viewer');
  });

  test('never sends private fields, for any member', async () => {
    const { mimansa } = await team();
    const response = await getWorkspace(await signIn(mimansa));
    expect(JSON.stringify(response.body)).not.toMatch(PRIVATE);
    for (const member of response.body.data.members) {
      expect(Object.keys(member).sort()).toEqual(['color', 'email', 'firstName', 'id', 'initials', 'name', 'role']);
    }
    expect(Object.keys(response.body.data.workspace).sort()).toEqual(['badge', 'id', 'name', 'slug']);
  });

  test('only shows the active workspace, not other workspaces the person belongs to', async () => {
    const { mimansa, workspace } = await team();
    const other = await Workspace.create({ name: 'Side project', slug: 'side', badge: 'SP', owner: mimansa._id });
    await Membership.create({ user: mimansa._id, workspace: other._id, role: 'owner' });
    const response = await getWorkspace(await signIn(mimansa));
    expect(response.body.data.workspace.id).toBe(String(workspace._id));
    expect(response.body.data.members).toHaveLength(3);
  });

  test('returns nulls when no workspace is active, even for a member of one', async () => {
    const { mimansa } = await team();
    await User.updateOne({ _id: mimansa._id }, { activeWorkspace: null });
    const response = await getWorkspace(await signIn(mimansa));
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ workspace: null, role: null, members: [] });
  });

  test('returns nulls when the active workspace no longer exists', async () => {
    const { mimansa, workspace } = await team();
    await Workspace.deleteOne({ _id: workspace._id });
    const response = await getWorkspace(await signIn(mimansa));
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ workspace: null, role: null, members: [] });
  });

  test('returns nulls when the active workspace points at nothing that ever existed', async () => {
    const user = await person('Lost', 'Reference', 5, { activeWorkspace: new mongoose.Types.ObjectId() });
    const response = await getWorkspace(await signIn(user));
    expect(response.body.data).toEqual({ workspace: null, role: null, members: [] });
  });

  test('returns nulls when the person was removed from their active workspace', async () => {
    const { mimansa, workspace } = await team();
    await Membership.deleteOne({ user: mimansa._id, workspace: workspace._id });
    const response = await getWorkspace(await signIn(mimansa));
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ workspace: null, role: null, members: [] });
  });

  test('skips a membership whose user account no longer exists', async () => {
    const { mimansa, priyanka } = await team();
    await User.deleteOne({ _id: priyanka._id });
    const response = await getWorkspace(await signIn(mimansa));
    expect(response.body.data.members.map((m) => m.firstName)).toEqual(['Tirth', 'Mimansa']);
  });

  test('ignores any user or workspace id sent in the request', async () => {
    const { mimansa, tirth } = await team();
    const other = await Workspace.create({ name: 'Private', slug: 'private', badge: 'PR', owner: tirth._id });
    const response = await request(app)
      .get(`/api/workspace?userId=${tirth._id}&workspaceId=${other._id}`)
      .set('Authorization', `Bearer ${await signIn(mimansa)}`)
      .send({ userId: String(tirth._id), workspaceId: String(other._id) });
    expect(response.body.data.role).toBe('member');
    expect(response.body.data.workspace.name).toBe('Team 3 · Weintern');
  });

  test('stops working once the sign-in ends', async () => {
    const { mimansa } = await team();
    const login = await request(app).post('/api/auth/login').send({ email: mimansa.email, password: PASSWORD });
    const cookie = login.headers['set-cookie'].find((c) => c.startsWith('syncspace_refresh=')).split(';')[0];
    await request(app).post('/api/auth/logout').set('Cookie', cookie).expect(200);
    expect((await getWorkspace(login.body.data.accessToken)).status).toBe(401);
  });
});
