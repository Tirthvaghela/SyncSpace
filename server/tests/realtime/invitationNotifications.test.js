import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Card, Invitation, Membership, Notification, User } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { INVITATION_TTL_MS } from '../../src/services/invitationService.js';
import { createToken, hashToken } from '../../src/utils/tokenHash.js';
import { useTestDatabase } from '../setup/database.js';
import { SECRET, connected, pause, person, signIn, startRealtimeServer, workspaceOf } from './helpers.js';
import { captureLogs } from '../../src/utils/logger.js';

// The inviter's `role` notification after an invitation is accepted, as the mock's
// notify(ctx, invite.inviterId, { type: 'role', text: 'accepted your invitation' })
// (client/src/mocks/handlers/auth.js), stored and sent as notification:new to the inviter's own
// user room once the acceptance has committed. Standalone database, real sockets.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

let passwordHash;
let rt;
let logs;
let capture;
beforeAll(async () => { passwordHash = await hashPassword('correct-horse-battery-9'); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  logs = [];
  jest.spyOn(console, 'error').mockImplementation((...args) => { logs.push(args.map(String).join(' ')); });
  // Every structured log record too, at every level (src/utils/logger.js), as readable lines.
  // The whole line (every field, for the checks that nothing secret is logged) and the message
  // alone (as console.error used to print it).
  capture = captureLogs({ format: 'pretty', onLine: (line, record) => { logs.push(line); if (record.msg) logs.push(record.msg); } });
  rt = await startRealtimeServer();
});
afterEach(async () => {
  capture.stop();
  await rt.stop();
  jest.restoreAllMocks();
});

const notificationsOn = (client) => {
  const seen = [];
  client.on('notification:new', (item) => seen.push(item));
  return seen;
};
async function until(list, count, ms = 3000) {
  const start = Date.now();
  while (list.length < count && Date.now() - start < ms) await pause(20);
  return list;
}
const quiet = async (list, ms = 600) => { await pause(ms); return list; };

// Tirth (owner) invites Ada, who has an account and no workspace. Mimansa is another member.
// Everyone is connected: Tirth on two tabs.
async function team({ role = 'member' } = {}) {
  const [owner, member, ada] = await Promise.all([person('Tirth', 1, passwordHash), person('Mimansa', 3, passwordHash), person('Ada', 5, passwordHash)]);
  const workspace = await workspaceOf(owner, 'team-3', [[member, 'member']]);
  const token = createToken();
  const invitation = await Invitation.create({
    tokenHash: hashToken(token), workspace: workspace._id, inviter: owner._id, email: ada.email, role,
    expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
  });
  const tokens = { owner: await signIn(owner), member: await signIn(member), ada: await signIn(ada) };
  const sockets = {
    owner: await connected(rt.connect({ token: tokens.owner })),
    ownerTab2: await connected(rt.connect({ token: tokens.owner })),
    member: await connected(rt.connect({ token: tokens.member })),
    ada: await connected(rt.connect({ token: tokens.ada })),
  };
  const seen = Object.fromEntries(Object.entries(sockets).map(([k, s]) => [k, notificationsOn(s)]));
  return { owner, member, ada, workspace, invitation, link: token, tokens, sockets, seen };
}
const accept = (t) => request(app).post(`/api/invites/${t.link}/accept`).set('Authorization', `Bearer ${t.tokens.ada}`);
const listed = async (t, who) => (await request(app).get('/api/notifications').set('Authorization', `Bearer ${t.tokens[who]}`).expect(200)).body.data;
const joined = async (t) => Boolean(await Membership.exists({ user: t.ada._id, workspace: t.workspace._id }));

describe('the inviter\'s notification when an invitation is accepted', () => {
  test('one `role` notification, "accepted your invitation", stored and sent to every tab of the inviter in the listing\'s shape', async () => {
    const t = await team();
    await accept(t).expect(200);
    const [onTab1] = await until(t.seen.owner, 1);
    const [onTab2] = await until(t.seen.ownerTab2, 1);
    const items = await listed(t, 'owner');
    expect(items).toHaveLength(1);
    expect(items[0]).toEqual({
      id: expect.stringMatching(/^[a-f0-9]{24}$/),
      userId: String(t.owner._id),
      type: 'role',
      actorId: String(t.ada._id),
      boardId: null,
      cardId: null,
      text: 'accepted your invitation',
      quote: null,
      createdAt: expect.any(String),
      read: false,
    });
    expect(onTab1).toEqual(items[0]);
    expect(onTab2).toEqual(items[0]);
    expect(await quiet(t.seen.owner)).toHaveLength(1);
    expect(await Notification.countDocuments()).toBe(1);
  });

  test('never the person accepting, nor anyone else in the workspace', async () => {
    const t = await team();
    await accept(t).expect(200);
    await until(t.seen.owner, 1);
    expect(await quiet(t.seen.ada)).toEqual([]);
    expect(t.seen.member).toEqual([]);
    expect(await listed(t, 'ada')).toEqual([]);
    expect(await listed(t, 'member')).toEqual([]);
  });

  test('a Viewer invitation notifies the inviter the same way', async () => {
    const t = await team({ role: 'viewer' });
    await accept(t).expect(200);
    expect(await until(t.seen.owner, 1)).toHaveLength(1);
    expect((await Membership.findOne({ user: t.ada._id })).role).toBe('viewer');
  });

  test('the inviter turned role notifications off in the app: none stored or sent, and Ada still joins', async () => {
    const t = await team();
    await User.updateOne({ _id: t.owner._id }, { 'notificationPreferences.role.inApp': false });
    await accept(t).expect(200);
    expect(await joined(t)).toBe(true);
    expect(await quiet(t.seen.owner)).toEqual([]);
    expect(await Notification.countDocuments()).toBe(0);
  });

  test('only email turned off: the in-app notification still comes', async () => {
    const t = await team();
    await User.updateOne({ _id: t.owner._id }, { 'notificationPreferences.role.email': false });
    await accept(t).expect(200);
    expect(await until(t.seen.owner, 1)).toHaveLength(1);
  });

  test('the inviter is no longer a member of the workspace: none stored or sent, and Ada still joins', async () => {
    const t = await team();
    await Membership.deleteOne({ user: t.owner._id, workspace: t.workspace._id });
    await accept(t).expect(200);
    expect(await joined(t)).toBe(true);
    expect(await quiet(t.seen.owner)).toEqual([]);
    expect(await Notification.countDocuments()).toBe(0);
  });

  test('a refused acceptance notifies nobody', async () => {
    const t = await team();
    const mimansa = request(app).post(`/api/invites/${t.link}/accept`).set('Authorization', `Bearer ${t.tokens.member}`);
    await mimansa.expect(403); // another account
    await request(app).post(`/api/invites/${createToken()}/accept`).set('Authorization', `Bearer ${t.tokens.ada}`).expect(404);
    jest.spyOn(Membership, 'create').mockRejectedValueOnce(new Error('disk full'));
    await accept(t).expect(500); // failed and undone
    expect(await quiet(t.seen.owner)).toEqual([]);
    expect(await Notification.countDocuments()).toBe(0);
  });

  test('a repeat after success: 404 and no second notification', async () => {
    const t = await team();
    await accept(t).expect(200);
    await accept(t).expect(404);
    await accept(t).expect(404);
    expect(await quiet(await until(t.seen.owner, 1))).toHaveLength(1);
    expect(await Notification.countDocuments()).toBe(1);
  });

  test('five acceptances at once: exactly one notification', async () => {
    const t = await team();
    const responses = await Promise.all(Array.from({ length: 5 }, () => accept(t)));
    expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await quiet(await until(t.seen.owner, 1))).toHaveLength(1);
    expect(await Notification.countDocuments()).toBe(1);
  });

  test('storing the notification fails: the acceptance stands, 200, and the failure is logged without the link', async () => {
    const t = await team();
    jest.spyOn(Notification, 'create').mockRejectedValueOnce(new Error('disk full'));
    expect((await accept(t).expect(200)).body).toEqual({ success: true, message: 'OK', data: null });
    expect(await joined(t)).toBe(true);
    expect((await Invitation.findById(t.invitation._id)).status).toBe('accepted');
    expect(String((await User.findById(t.ada._id)).activeWorkspace)).toBe(String(t.workspace._id));
    expect(await quiet(t.seen.owner)).toEqual([]);
    expect(logs.join('\n')).toContain(`Could not notify the inviter of an accepted invitation (invitation ${t.invitation._id}): disk full`);
    expect(logs.join('\n')).not.toContain(t.link);
  });

  test('reading the inviter fails: the acceptance still stands', async () => {
    const t = await team();
    const findById = User.findById.bind(User);
    // Only the notification's read of the inviter (its preferences) fails.
    jest.spyOn(User, 'findById').mockImplementation((id, projection, ...rest) => (projection?.notificationPreferences
      ? Promise.reject(new Error('connection reset'))
      : findById(id, projection, ...rest)));
    await accept(t).expect(200);
    expect(await joined(t)).toBe(true);
    expect(await quiet(t.seen.owner)).toEqual([]);
    expect(logs.join('\n')).toContain('Could not notify the inviter of an accepted invitation');
  });

  test('sending it fails: the acceptance stands, the notification is stored, and the inbox still shows it', async () => {
    const t = await team();
    // publishNotifications reads card display ids before sending; make that read fail once.
    jest.spyOn(Card, 'find').mockRejectedValueOnce(new Error('connection reset'));
    await accept(t).expect(200);
    expect(await joined(t)).toBe(true);
    expect(await quiet(t.seen.owner)).toEqual([]);
    expect((await listed(t, 'owner')).map((n) => n.text)).toEqual(['accepted your invitation']);
    expect(logs.join('\n')).toContain('Could not publish notifications: connection reset');
  });
});
