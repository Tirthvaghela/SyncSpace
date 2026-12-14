import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Membership, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { captureLogs } from '../../src/utils/logger.js';
import { useTestDatabase } from '../setup/database.js';

// The security log (src/services/securityLog.js): failed logins, lockouts, role changes, member
// removals and ownership transfers are recorded with ids, the client address and the request id,
// once, and only when they happen. Nothing in the log output may contain a password, an email
// address, a token or a cookie.
const PASSWORD = 'correct-horse-battery-9';
const WRONG = 'wrong-horse-battery-0';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(30_000);

let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_seclog_${seq}`; };
let logs;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  logs = captureLogs({ level: 'debug' });
});
afterEach(() => { logs.stop(); });

let n = 0;
const person = (first) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}${n++}@team3.dev`,
  passwordHash, color: 'var(--user-1)', verified: true,
});
const login = (email, password) => request(app).post('/api/auth/login').send({ email, password });
const signIn = async (user) => (await login(user.email, PASSWORD).expect(200)).body.data.accessToken;
const as = (call, token) => call.set('Authorization', `Bearer ${token}`);
const security = () => logs.records.filter((r) => r.security === true);
const events = (name) => security().filter((r) => r.event === name);

async function team() {
  const [owner, admin, member] = await Promise.all(['Olivia', 'Adam', 'Mia'].map(person));
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [admin, 'admin'], [member, 'member']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const tokens = { owner: await signIn(owner), admin: await signIn(admin), member: await signIn(member) };
  return { owner, admin, member, workspace, tokens };
}

// Every value that must never reach the log.
function expectNoSecrets(values) {
  const text = logs.text();
  for (const value of values.filter(Boolean)) expect(text).not.toContain(value);
  expect(text).not.toMatch(/@team3\.dev|@nowhere\.test/); // no email address of any kind
  expect(text).not.toMatch(/eyJ[\w-]+\.[\w-]+\.[\w-]+/); // no JWT
  expect(text).not.toMatch(/syncspace_refresh=/i);
}

describe('failed logins and lockouts', () => {
  test('a wrong password: auth.login_failed with the account id, the address and the request id; nothing secret', async () => {
    const user = await person('Wanda');
    const response = await login(user.email, WRONG).expect(401);
    const [event] = events('auth.login_failed');
    expect(event).toMatchObject({ level: 'warn', security: true, accountId: String(user._id), reason: 'wrong_password' });
    expect(event.ip).toEqual(expect.any(String));
    expect(event.ip.length).toBeGreaterThan(0);
    expect(event.requestId).toBe(response.headers['x-request-id']);
    expectNoSecrets([WRONG, PASSWORD, user.email]);
  });

  test('an unknown email: logged without any account id, and without the email', async () => {
    await login('ghost@nowhere.test', WRONG).expect(401);
    const [event] = events('auth.login_failed');
    expect(event).toMatchObject({ accountId: null, reason: 'unknown_account' });
    expectNoSecrets([WRONG, 'ghost@nowhere.test']);
  });

  test('the fifth failure locks the email (auth.account_locked); attempts while locked are refused and logged', async () => {
    const user = await person('Lucy');
    for (let i = 0; i < 4; i += 1) await login(user.email, WRONG).expect(401);
    await login(user.email, WRONG).expect(429);
    expect(events('auth.login_failed')).toHaveLength(5);
    const [locked] = events('auth.account_locked');
    expect(locked).toMatchObject({ level: 'warn', accountId: String(user._id), lockedForSeconds: 900 });
    // Even the right password is refused while locked, and that is logged without an account id.
    await login(user.email, PASSWORD).expect(429);
    const [refused] = events('auth.login_refused_locked');
    expect(refused).toMatchObject({ level: 'warn', lockedForSeconds: expect.any(Number) });
    expect(refused.accountId).toBeUndefined();
    expectNoSecrets([WRONG, PASSWORD, user.email]);
  });

  test('a successful login is not a security event', async () => {
    const user = await person('Sam');
    await signIn(user);
    expect(security()).toEqual([]);
  });
});

describe('role changes, removals and ownership transfers', () => {
  test('a role change: members.role_changed with actor, target, both roles and the address; once', async () => {
    const t = await team();
    const clientMutationId = mid();
    const change = () => as(request(app).patch(`/api/workspace/members/${t.member._id}`), t.tokens.owner).send({ role: 'viewer', clientMutationId });
    await change().expect(200);
    await change().expect(200); // the same request again: answered from the record, not a new change
    const logged = events('members.role_changed');
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      level: 'info', workspaceId: String(t.workspace._id), actorId: String(t.owner._id), targetId: String(t.member._id), fromRole: 'member', toRole: 'viewer',
    });
    expect(logged[0].ip).toEqual(expect.any(String));
    expectNoSecrets([t.tokens.owner, t.owner.email, t.member.email]);
  });

  test('no event when nothing changes or the change is refused', async () => {
    const t = await team();
    await as(request(app).patch(`/api/workspace/members/${t.member._id}`), t.tokens.owner).send({ role: 'member', clientMutationId: mid() }).expect(200);
    await as(request(app).patch(`/api/workspace/members/${t.admin._id}`), t.tokens.member).send({ role: 'viewer', clientMutationId: mid() }).expect(403);
    expect(events('members.role_changed')).toEqual([]);
  });

  test('removing a member and leaving: members.removed, with `left` telling them apart', async () => {
    const t = await team();
    await as(request(app).delete(`/api/workspace/members/${t.member._id}`), t.tokens.admin).send({ clientMutationId: mid() }).expect(200);
    await as(request(app).delete(`/api/workspace/members/${t.admin._id}`), t.tokens.admin).send({ clientMutationId: mid() }).expect(200);
    const [removed, left] = events('members.removed');
    expect(removed).toMatchObject({ actorId: String(t.admin._id), targetId: String(t.member._id), role: 'member', left: false, workspaceId: String(t.workspace._id) });
    expect(left).toMatchObject({ actorId: String(t.admin._id), targetId: String(t.admin._id), role: 'admin', left: true });
    expectNoSecrets([t.tokens.admin, t.admin.email, t.member.email]);
  });

  test('an ownership transfer: workspace.owner_transferred from the owner to the admin', async () => {
    const t = await team();
    await as(request(app).post('/api/workspace/owner'), t.tokens.owner).send({ userId: String(t.admin._id), clientMutationId: mid() }).expect(200);
    const [event] = events('workspace.owner_transferred');
    expect(event).toMatchObject({ level: 'info', workspaceId: String(t.workspace._id), actorId: String(t.owner._id), targetId: String(t.admin._id) });
    expect(event.ip).toEqual(expect.any(String));
    // Refused (a member asking): no event.
    await as(request(app).post('/api/workspace/owner'), t.tokens.member).send({ userId: String(t.owner._id), clientMutationId: mid() }).expect(403);
    expect(events('workspace.owner_transferred')).toHaveLength(1);
    expectNoSecrets([t.tokens.owner, t.owner.email, t.admin.email]);
  });
});
