import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, Invitation, List, Membership, Notification, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { outbox } from '../../src/services/email/emailService.js';
import { INVITATION_TTL_MS } from '../../src/services/invitationService.js';
import { createToken, hashToken } from '../../src/utils/tokenHash.js';
import { useTestDatabase } from '../setup/database.js';

// GET and PUT /api/notifications/preferences, as the mock answers them
// (client/src/mocks/handlers/workspaces.js and shared.js, defaultPreferences).
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(20_000);

// The mock's defaultPreferences(), written out.
const DEFAULTS = {
  mention: { inApp: true, email: true }, assignment: { inApp: true, email: true }, due: { inApp: true, email: false },
  comment: { inApp: true, email: false }, role: { inApp: true, email: true },
};
const ALL = (inApp, email) => Object.fromEntries(Object.keys(DEFAULTS).map((type) => [type, { inApp, email }]));
const ENDED = { success: false, message: 'Your session has ended. Log in again.' };

let passwordHash;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => { await Promise.all(rateLimitStores.map((store) => store.resetAll())); });

let colour = 0;
const person = (first, extra = {}) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
  passwordHash, color: `var(--user-${(colour++ % 8) + 1})`, verified: true, ...extra,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const authed = (call, token) => (token ? call.set('Authorization', `Bearer ${token}`) : call);
const api = {
  get: (token, path = '/api/notifications/preferences') => authed(request(app).get(path), token),
  put: (token, body, path = '/api/notifications/preferences') => {
    const call = authed(request(app).put(path), token);
    return body === undefined ? call : call.send(body);
  },
  editCard: (token, cardId, changes, clientMutationId) => authed(request(app).patch(`/api/cards/${cardId}`), token).send({ changes, clientMutationId }),
  accept: (token, link) => authed(request(app).post(`/api/invites/${link}/accept`), token),
};
const stored = async (user) => (await User.findById(user._id).lean()).notificationPreferences;

async function team() {
  const [owner, member, other] = await Promise.all([person('Tirth'), person('Mimansa'), person('Priyanka')]);
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [member, 'member'], [other, 'member']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const board = await Board.create({ workspace: workspace._id, name: 'Sprint' });
  const todo = await List.create({ board: board._id, name: 'To do', position: 1 });
  const card = await Card.create({ board: board._id, list: todo._id, position: 1, title: 'Card' });
  const [ownerToken, memberToken, otherToken] = await Promise.all([signIn(owner), signIn(member), signIn(other)]);
  return { owner, member, other, workspace, board, card, tokens: { owner: ownerToken, member: memberToken, other: otherToken } };
}

describe('GET /api/notifications/preferences', () => {
  test("answers the mock's defaults for someone who never saved any", async () => {
    const t = await team();
    expect((await api.get(t.tokens.member).expect(200)).body).toEqual({ success: true, message: 'OK', data: DEFAULTS });
  });

  test('answers the stored preferences, with exactly the five types and two channels', async () => {
    const t = await team();
    const mine = { ...ALL(false, true), assignment: { inApp: true, email: false } };
    await User.updateOne({ _id: t.member._id }, { notificationPreferences: mine });
    const { body } = await api.get(t.tokens.member).expect(200);
    expect(body.data).toEqual(mine);
    expect(Object.keys(body.data)).toEqual(['mention', 'assignment', 'due', 'comment', 'role']);
    expect(JSON.stringify(body)).not.toMatch(/_id|__v|passwordHash|email":"/);
  });

  test('fills a missing or unreadable stored value with the default', async () => {
    const t = await team();
    // Written past Mongoose, as an older or hand-edited document could be.
    await User.collection.updateOne({ _id: t.member._id }, { $set: { notificationPreferences: { mention: { inApp: false }, due: { email: 'yes' } } } });
    expect((await api.get(t.tokens.member).expect(200)).body.data).toEqual({ ...DEFAULTS, mention: { inApp: false, email: true } });
    await User.collection.updateOne({ _id: t.member._id }, { $unset: { notificationPreferences: '' } });
    expect((await api.get(t.tokens.member).expect(200)).body.data).toEqual(DEFAULTS);
  });

  test('reads only the signed-in person; a user id in the query is ignored', async () => {
    const t = await team();
    await User.updateOne({ _id: t.owner._id }, { notificationPreferences: ALL(false, false) });
    const path = `/api/notifications/preferences?userId=${t.owner._id}&user=${t.owner._id}`;
    expect((await api.get(t.tokens.member, path).expect(200)).body.data).toEqual(DEFAULTS);
    expect((await api.get(t.tokens.owner).expect(200)).body.data).toEqual(ALL(false, false));
  });

  test('refuses a request without a session (401); an unverified account may read, as with GET /api/notifications', async () => {
    const t = await team();
    expect((await api.get(null).expect(401)).body).toEqual(ENDED);
    expect((await api.get('not-a-token').expect(401)).body).toEqual(ENDED);
    await User.updateOne({ _id: t.member._id }, { verified: false });
    expect((await api.get(t.tokens.member).expect(200)).body.data).toEqual(DEFAULTS);
  });

  test('works without a workspace', async () => {
    const loner = await person('Loner');
    expect((await api.get(await signIn(loner)).expect(200)).body.data).toEqual(DEFAULTS);
  });
});

describe('PUT /api/notifications/preferences', () => {
  test('saves all five types with both channels, answers them, and a later GET returns them', async () => {
    const t = await team();
    const next = {
      mention: { inApp: false, email: true }, assignment: { inApp: true, email: false }, due: { inApp: false, email: true },
      comment: { inApp: true, email: true }, role: { inApp: false, email: false },
    };
    expect((await api.put(t.tokens.member, next).expect(200)).body).toEqual({ success: true, message: 'OK', data: next });
    expect(await stored(t.member)).toEqual(next);
    expect((await api.get(t.tokens.member).expect(200)).body.data).toEqual(next);
    // The Inbox sends the whole object back with one toggle changed.
    const toggled = { ...next, due: { ...next.due, inApp: true } };
    expect((await api.put(t.tokens.member, toggled).expect(200)).body.data).toEqual(toggled);
    expect((await api.get(t.tokens.member).expect(200)).body.data).toEqual(toggled);
  });

  test('a missing channel or type becomes false, as in the mock', async () => {
    const t = await team();
    const { body } = await api.put(t.tokens.member, { mention: { inApp: true }, due: { email: true }, role: {} }).expect(200);
    expect(body.data).toEqual({
      mention: { inApp: true, email: false }, assignment: { inApp: false, email: false }, due: { inApp: false, email: true },
      comment: { inApp: false, email: false }, role: { inApp: false, email: false },
    });
    expect(await stored(t.member)).toEqual(body.data);
    expect((await api.put(t.tokens.member, {}).expect(200)).body.data).toEqual(ALL(false, false));
  });

  test('converts each value with JavaScript truthiness, exactly as Boolean() in the mock', async () => {
    const t = await team();
    const cases = [
      [false, false], [0, false], ['', false], [null, false],
      [true, true], [1, true], [-1, true], ['false', true], ['0', true], ['yes', true], [[], true], [{}, true],
    ];
    for (const [value, expected] of cases) {
      const { body } = await api.put(t.tokens.member, ALL(value, value)).expect(200);
      expect([value, body.data]).toEqual([value, ALL(expected, expected)]);
      expect(await stored(t.member)).toEqual(ALL(expected, expected));
    }
  });

  test('a type that is not an object, or a body that is not one, gives false everywhere', async () => {
    const t = await team();
    const odd = { mention: 'yes', assignment: true, due: 1, comment: null, role: ['inApp'] };
    expect((await api.put(t.tokens.member, odd).expect(200)).body.data).toEqual(ALL(false, false));
    await api.put(t.tokens.member, DEFAULTS).expect(200);
    expect((await api.put(t.tokens.member, [DEFAULTS]).expect(200)).body.data).toEqual(ALL(false, false));
    await api.put(t.tokens.member, DEFAULTS).expect(200);
    expect((await api.put(t.tokens.member).expect(200)).body.data).toEqual(ALL(false, false)); // no body at all
  });

  test('ignores unknown keys, at the top and inside a type, and stores none of them', async () => {
    const t = await team();
    const body = { ...DEFAULTS, clientMutationId: 'm_1', digest: { inApp: true }, mention: { inApp: true, email: false, sms: true }, $set: { verified: false } };
    expect((await api.put(t.tokens.member, body).expect(200)).body.data).toEqual({ ...DEFAULTS, mention: { inApp: true, email: false } });
    const saved = await User.findById(t.member._id).lean();
    expect(saved.notificationPreferences).toEqual({ ...DEFAULTS, mention: { inApp: true, email: false } });
    expect(saved.verified).toBe(true);
    expect(JSON.stringify(saved)).not.toMatch(/digest|sms|clientMutationId/);
  });

  test('a malformed JSON body is refused (400) and changes nothing', async () => {
    const t = await team();
    await api.put(t.tokens.member, ALL(false, true)).expect(200);
    const { body } = await authed(request(app).put('/api/notifications/preferences'), t.tokens.member)
      .set('Content-Type', 'application/json').send('{"mention":').expect(400);
    expect(body).toEqual({ success: false, message: 'Request body is not valid JSON' });
    expect(await stored(t.member)).toEqual(ALL(false, true));
  });

  test('changes only the signed-in person, whatever ids the body or query name', async () => {
    const t = await team();
    const body = { ...ALL(false, false), userId: String(t.owner._id), _id: String(t.owner._id), user: String(t.owner._id) };
    await api.put(t.tokens.member, body, `/api/notifications/preferences?userId=${t.owner._id}`).expect(200);
    expect(await stored(t.member)).toEqual(ALL(false, false));
    expect(await stored(t.owner)).toEqual(DEFAULTS);
    expect(await stored(t.other)).toEqual(DEFAULTS);
    expect((await api.get(t.tokens.owner).expect(200)).body.data).toEqual(DEFAULTS);
  });

  test('leaves every other field of the account as it was', async () => {
    const t = await team();
    const before = await User.findById(t.member._id).select('+passwordHash').lean();
    await api.put(t.tokens.member, ALL(false, true)).expect(200);
    const after = await User.findById(t.member._id).select('+passwordHash').lean();
    const rest = ({ notificationPreferences, updatedAt, ...fields }) => fields;
    expect(rest(after)).toEqual(rest(before));
    expect(after.updatedAt.getTime()).toBeGreaterThanOrEqual(before.updatedAt.getTime());
    expect(after.notificationPreferences).toEqual(ALL(false, true));
    // The session still works, and nothing else about the person's notifications changed.
    await request(app).get('/api/notifications').set('Authorization', `Bearer ${t.tokens.member}`).expect(200);
  });

  test('refuses a request without a session (401) and an unverified account (403), changing nothing', async () => {
    const t = await team();
    expect((await api.put(null, ALL(false, false)).expect(401)).body).toEqual(ENDED);
    await User.updateOne({ _id: t.member._id }, { verified: false });
    const { body } = await api.put(t.tokens.member, ALL(false, false)).expect(403);
    expect(body).toEqual({ success: false, message: 'Verify your email before continuing.', data: { unverified: true } });
    expect(await stored(t.member)).toEqual(DEFAULTS);
  });

  test('saving email choices sends no email; the next assignment sends one (notificationEmail.test.js has the rest)', async () => {
    const t = await team();
    const sent = outbox.length;
    await api.put(t.tokens.member, ALL(true, true)).expect(200);
    expect(await stored(t.member)).toEqual(ALL(true, true));
    expect(outbox.length).toBe(sent);
    await api.editCard(t.tokens.owner, t.card.displayId, { assigneeIds: [String(t.member._id)] }, 'm_email').expect(200);
    expect(await Notification.countDocuments({ recipient: t.member._id, type: 'assignment' })).toBe(1);
    expect(outbox.length).toBe(sent + 1);
    expect(outbox[0].to).toBe(t.member.email);
  });
});

describe('saved preferences control in-app notifications', () => {
  const assignments = (user) => Notification.countDocuments({ recipient: user._id, type: 'assignment' });

  test('assignment: off means no notification, on again means one', async () => {
    const t = await team();
    await api.put(t.tokens.member, { ...DEFAULTS, assignment: { inApp: false, email: true } }).expect(200);
    await api.editCard(t.tokens.owner, t.card.displayId, { assigneeIds: [String(t.member._id), String(t.other._id)] }, 'm_a1').expect(200);
    expect(await assignments(t.member)).toBe(0);
    expect(await assignments(t.other)).toBe(1); // someone else's preferences are their own

    await api.put(t.tokens.member, DEFAULTS).expect(200);
    await api.editCard(t.tokens.owner, t.card.displayId, { assigneeIds: [] }, 'm_a2').expect(200);
    await api.editCard(t.tokens.owner, t.card.displayId, { assigneeIds: [String(t.member._id)] }, 'm_a3').expect(200);
    expect(await assignments(t.member)).toBe(1);
    const { body } = await request(app).get('/api/notifications').set('Authorization', `Bearer ${t.tokens.member}`).expect(200);
    expect(body.data.map((n) => [n.type, n.text])).toEqual([['assignment', 'assigned you']]);
  });

  test('assignment: turning off only the email channel still notifies in the app', async () => {
    const t = await team();
    await api.put(t.tokens.member, { ...DEFAULTS, assignment: { inApp: true, email: false } }).expect(200);
    await api.editCard(t.tokens.owner, t.card.displayId, { assigneeIds: [String(t.member._id)] }, 'm_a4').expect(200);
    expect(await assignments(t.member)).toBe(1);
  });

  test('assignment: a PUT that leaves the type out turns it off, as in the mock', async () => {
    const t = await team();
    await api.put(t.tokens.member, { mention: DEFAULTS.mention }).expect(200);
    await api.editCard(t.tokens.owner, t.card.displayId, { assigneeIds: [String(t.member._id)] }, 'm_a5').expect(200);
    expect(await assignments(t.member)).toBe(0);
  });

  async function invite(inviter, workspace, invitee) {
    const token = createToken();
    await Invitation.create({
      tokenHash: hashToken(token), workspace: workspace._id, inviter: inviter._id, email: invitee.email, role: 'member',
      expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
    });
    return token;
  }
  const roles = (user) => Notification.countDocuments({ recipient: user._id, type: 'role' });

  test('role: off means accepting an invitation does not notify the inviter, on means it does', async () => {
    const t = await team();
    const [ada, ben] = await Promise.all([person('Ada'), person('Ben')]);
    const [adaLink, benLink] = await Promise.all([invite(t.owner, t.workspace, ada), invite(t.owner, t.workspace, ben)]);

    await api.put(t.tokens.owner, { ...DEFAULTS, role: { inApp: false, email: true } }).expect(200);
    await api.accept(await signIn(ada), adaLink).expect(200);
    expect(await roles(t.owner)).toBe(0);
    expect(await Membership.exists({ user: ada._id, workspace: t.workspace._id })).toBeTruthy(); // the join itself still happened

    await api.put(t.tokens.owner, { ...DEFAULTS, role: { inApp: true, email: false } }).expect(200);
    await api.accept(await signIn(ben), benLink).expect(200);
    expect(await roles(t.owner)).toBe(1);
    const { body } = await request(app).get('/api/notifications').set('Authorization', `Bearer ${t.tokens.owner}`).expect(200);
    expect(body.data.map((n) => [n.type, n.actorId, n.text])).toEqual([['role', String(ben._id), 'accepted your invitation']]);
  });
});
