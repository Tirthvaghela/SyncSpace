import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';
import { connected, pause, person, refused, SECRET, signIn, startRealtimeServer, workspaceOf } from './helpers.js';

// Settings (Phase 4) over real Socket.io connections: a rename reaches every member's open tabs as
// workspace:updated (and nobody else's); a name change and an ownership transfer reach them as the
// existing workspace:member-updated; ending sign-ins ends exactly those sign-ins' connections.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(60_000);

let passwordHash;
let rt;
let seq = 0;
const mid = () => { seq += 1; return `m_setev_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword('correct-horse-battery-9'); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  rt = await startRealtimeServer();
});
afterEach(async () => {
  await rt.stop();
  jest.restoreAllMocks();
});

const authed = (call, token) => call.set('Authorization', `Bearer ${token}`);
const id = (user) => String(user._id);
function record(client) {
  const events = [];
  client.onAny((name, payload) => events.push({ name, payload }));
  return events;
}
const named = (events, name) => events.filter((e) => e.name === name);
async function until(check, ms = 3000) {
  const start = Date.now();
  while (!(await check()) && Date.now() - start < ms) await pause(20);
}
const quiet = () => pause(400);

// Owner, admin, member and Viewer of one workspace, and an outsider in another, each with one tab.
async function team() {
  const [owner, admin, member, viewer, outsider] = await Promise.all(['Tirth', 'Aadarsh', 'Mimansa', 'Vera', 'Olivia'].map((n, i) => person(n, i + 1, passwordHash)));
  const workspace = await workspaceOf(owner, 'team-3', [[admin, 'admin'], [member, 'member'], [viewer, 'viewer']]);
  await workspaceOf(outsider, 'elsewhere');
  const people = { owner, admin, member, viewer, outsider };
  const tokens = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([k, u]) => [k, await signIn(u)])));
  const sockets = {};
  const seen = {};
  for (const [key, token] of Object.entries(tokens)) {
    sockets[key] = await connected(rt.connect({ token }));
    seen[key] = record(sockets[key]);
  }
  await quiet();
  for (const key of Object.keys(seen)) seen[key].length = 0;
  return { ...people, workspace, tokens, sockets, seen };
}
const MEMBERS = ['owner', 'admin', 'member', 'viewer'];

test('a rename reaches every member as workspace:updated, with only the public fields, and no outsider', async () => {
  const t = await team();
  const { body } = await authed(request(app).patch('/api/workspace'), t.tokens.admin).send({ name: 'Weintern Platform', currentName: 'Space team-3' }).expect(200);
  const expected = { workspaceId: id(t.workspace), actorId: id(t.admin), workspace: { id: id(t.workspace), name: 'Weintern Platform', slug: 'team-3', badge: 'WP' } };
  expect(body.data).toEqual(expected.workspace);
  for (const key of MEMBERS) {
    await until(() => named(t.seen[key], 'workspace:updated').length === 1);
    expect(named(t.seen[key], 'workspace:updated').map((e) => e.payload)).toEqual([expected]);
  }
  await quiet();
  expect(t.seen.outsider).toEqual([]);
});

test('a refused or unchanged rename sends nothing', async () => {
  const t = await team();
  await authed(request(app).patch('/api/workspace'), t.tokens.member).send({ name: 'Nope', currentName: 'Space team-3' }).expect(403);
  await authed(request(app).patch('/api/workspace'), t.tokens.owner).send({ name: 'Space team-3', currentName: 'Space team-3' }).expect(200);
  await quiet();
  for (const key of Object.keys(t.seen)) expect(named(t.seen[key], 'workspace:updated')).toEqual([]);
});

test('a name change reaches the members as workspace:member-updated, role included; not outsiders', async () => {
  const t = await team();
  await authed(request(app).patch('/api/auth/me'), t.tokens.member).send({ name: 'Mimansa Narendra Patle' }).expect(200);
  const member = { id: id(t.member), name: 'Mimansa Narendra Patle', firstName: 'Mimansa', initials: 'MP', email: t.member.email, color: t.member.color, role: 'member' };
  for (const key of MEMBERS) {
    await until(() => named(t.seen[key], 'workspace:member-updated').length === 1);
    expect(named(t.seen[key], 'workspace:member-updated').map((e) => e.payload)).toEqual([{ workspaceId: id(t.workspace), actorId: id(t.member), clientMutationId: null, member }]);
  }
  await quiet();
  expect(t.seen.outsider).toEqual([]);
});

test('a transfer: the new owner is told, then every member gets both members\' new roles', async () => {
  const t = await team();
  const clientMutationId = mid();
  await authed(request(app).post('/api/workspace/owner'), t.tokens.owner).send({ userId: id(t.admin), clientMutationId }).expect(200);
  for (const key of MEMBERS) {
    await until(() => named(t.seen[key], 'workspace:member-updated').length === 2);
    expect(named(t.seen[key], 'workspace:member-updated').map((e) => [e.payload.member.id, e.payload.member.role, e.payload.clientMutationId]))
      .toEqual([[id(t.admin), 'owner', clientMutationId], [id(t.owner), 'admin', clientMutationId]]);
  }
  expect(t.seen.admin[0]).toMatchObject({ name: 'notification:new', payload: { text: 'made you the owner of Space team-3' } });
  await quiet();
  expect(t.seen.outsider).toEqual([]);
});

test('ending one other sign-in ends its connections; this one stays connected', async () => {
  const t = await team();
  const phoneToken = await signIn(t.member);
  const phone = await connected(rt.connect({ token: phoneToken }));
  const { sessions } = (await authed(request(app).get('/api/auth/sessions'), t.tokens.member).expect(200)).body.data;
  const other = sessions.find((s) => !s.current);
  await authed(request(app).delete(`/api/auth/sessions/${other.id}`), t.tokens.member).expect(200);
  await until(() => !phone.connected);
  expect(phone.connected).toBe(false);
  await quiet();
  expect(t.sockets.member.connected).toBe(true);
  await refused(rt.connect({ token: phoneToken })); // and cannot connect again
});

test('"sign out other sessions" and a password change end the other sign-ins\' connections only', async () => {
  const t = await team();
  const [a, b] = [await signIn(t.member), await signIn(t.member)];
  const [socketA, socketB] = [await connected(rt.connect({ token: a })), await connected(rt.connect({ token: b }))];
  await authed(request(app).delete('/api/auth/sessions'), t.tokens.member).expect(200);
  await until(() => !socketA.connected && !socketB.connected);
  expect([socketA.connected, socketB.connected]).toEqual([false, false]);

  const c = await signIn(t.member);
  const socketC = await connected(rt.connect({ token: c }));
  await authed(request(app).post('/api/auth/password'), t.tokens.member).send({ currentPassword: 'correct-horse-battery-9', newPassword: 'brand-new-password-2' }).expect(200);
  await until(() => !socketC.connected);
  expect(socketC.connected).toBe(false);
  await quiet();
  expect(t.sockets.member.connected).toBe(true);
  // Other people's connections are untouched.
  for (const key of ['owner', 'admin', 'viewer', 'outsider']) expect(t.sockets[key].connected).toBe(true);
});
