import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Notification, User } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';
import { SECRET, connected, pause, person, signIn, startRealtimeServer, workspaceOf } from './helpers.js';

// notification:new after POST /api/access-requests, as the mock's notify() emits it: to each
// owner's own tabs, in the shape of GET /api/notifications. Standalone database.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

let passwordHash;
let rt;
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

function record(client) {
  const events = [];
  client.onAny((name, payload) => events.push({ name, payload }));
  return events;
}
async function until(events, count, ms = 3000) {
  const start = Date.now();
  while (events.length < count && Date.now() - start < ms) await pause(20);
  return events;
}

async function team() {
  const [owner, coOwner, admin, member] = await Promise.all(['Tirth', 'Ada', 'Aadarsh', 'Mimansa'].map((n, i) => person(n, i + 1, passwordHash)));
  await workspaceOf(owner, 'team-3', [[coOwner, 'owner'], [admin, 'admin'], [member, 'member']]);
  const people = { owner, coOwner, admin, member };
  const tokens = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([key, user]) => [key, await signIn(user)])));
  const seen = {};
  for (const [key, token] of Object.entries(tokens)) seen[key] = record(await connected(rt.connect({ token })));
  return { ...people, tokens, seen };
}
const ask = (token, page) => request(app).post('/api/access-requests').set('Authorization', `Bearer ${token}`).send({ page });

test('each owner receives notification:new, exactly as their inbox lists it; nobody else hears anything', async () => {
  const t = await team();
  await ask(t.tokens.member, 'Settings').expect(200);
  const [toOwner] = await until(t.seen.owner, 1);
  const [toCoOwner] = await until(t.seen.coOwner, 1);
  const ownerInbox = (await request(app).get('/api/notifications').set('Authorization', `Bearer ${t.tokens.owner}`).expect(200)).body.data;
  expect(toOwner).toEqual({ name: 'notification:new', payload: ownerInbox[0] });
  expect(toOwner.payload).toEqual({
    id: expect.any(String), userId: String(t.owner._id), type: 'role', actorId: String(t.member._id), boardId: null, cardId: null,
    text: 'asked for access to Settings', quote: null, createdAt: expect.any(String), read: false,
  });
  expect(toCoOwner.payload.userId).toBe(String(t.coOwner._id));
  await pause(600);
  expect(t.seen.owner).toHaveLength(1);
  expect(t.seen.admin).toEqual([]);
  expect(t.seen.member).toEqual([]);
});

test('an owner with in-app role notifications off receives nothing; a failed request sends nothing', async () => {
  const t = await team();
  await User.updateOne({ _id: t.coOwner._id }, { 'notificationPreferences.role.inApp': false });
  await ask(t.tokens.member, 'Settings').expect(200);
  await until(t.seen.owner, 1);
  await pause(600);
  expect(t.seen.coOwner).toEqual([]);

  jest.spyOn(Notification, 'create').mockRejectedValueOnce(new Error('disk full'));
  await ask(t.tokens.member, 'Members').expect(500);
  await pause(600);
  expect(t.seen.owner).toHaveLength(1);
});
