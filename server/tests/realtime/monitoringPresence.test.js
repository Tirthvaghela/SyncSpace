import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Membership } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';
import { connected, pause, person, SECRET, signIn, startRealtimeServer, workspaceOf } from './helpers.js';

// Monitoring's "connected now" (Phase 5) over real Socket.io connections: the people of THIS
// workspace with a tab showing it, counted from the presence room and checked against current
// membership. Tabs are counted apart from people, and nobody from another workspace is included.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(60_000);

const P = 'presence:update';
const ONLINE = { hello: true, boardId: null, cardId: null, location: 'Online' };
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

const monitoring = (token) => request(app).get('/api/workspace/monitoring').set('Authorization', `Bearer ${token}`);
const inRoom = async (room) => (await rt.realtime.io.in(room).fetchSockets()).length;
async function until(check, ms = 3000) {
  const start = Date.now();
  while (!(await check()) && Date.now() - start < ms) await pause(20);
}
async function online(token) {
  const socket = await connected(rt.connect({ token }));
  socket.emit(P, ONLINE);
  return socket;
}

test('counts the members with a tab open here, their tabs separately, and nobody from elsewhere', async () => {
  const [owner, admin, member, viewer, outsider] = await Promise.all(['Tirth', 'Aadarsh', 'Mimansa', 'Vera', 'Olivia'].map((n, i) => person(n, i + 1, passwordHash)));
  const workspace = await workspaceOf(owner, 'team-3', [[admin, 'admin'], [member, 'member'], [viewer, 'viewer']]);
  const elsewhere = await workspaceOf(outsider, 'elsewhere');
  const tokens = { owner: await signIn(owner), admin: await signIn(admin), member: await signIn(member), outsider: await signIn(outsider) };

  // Nobody online yet: real-time is attached, so the answer is a real zero.
  expect((await monitoring(tokens.owner).expect(200)).body.data.people.connected).toEqual({ status: 'available', people: 0, tabs: 0 });
  expect((await monitoring(tokens.owner)).body.data.service.liveUpdates).toBe('available');

  await online(tokens.owner);
  await online(tokens.owner); // a second tab of the same person
  await online(tokens.member);
  const removedLater = await online(tokens.admin);
  await online(tokens.outsider);
  await until(async () => (await inRoom(`workspace:${workspace._id}`)) === 4 && (await inRoom(`workspace:${elsewhere._id}`)) === 1);

  const data = (await monitoring(tokens.owner).expect(200)).body.data;
  expect(data.people.connected).toEqual({ status: 'available', people: 3, tabs: 4 });
  expect(data.people.members).toBe(4); // members, connected or not
  expect((await monitoring(tokens.outsider).expect(200)).body.data.people.connected).toEqual({ status: 'available', people: 1, tabs: 1 });

  // Someone removed from the workspace is not counted, even before their tab is taken out.
  await Membership.deleteOne({ user: admin._id });
  expect((await monitoring(tokens.owner).expect(200)).body.data.people.connected).toEqual({ status: 'available', people: 2, tabs: 3 });

  // A tab that closes stops counting.
  removedLater.disconnect();
  await until(async () => (await inRoom(`workspace:${workspace._id}`)) === 3);
  expect((await monitoring(tokens.owner).expect(200)).body.data.people.connected).toEqual({ status: 'available', people: 2, tabs: 3 });
});
