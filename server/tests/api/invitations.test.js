import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { TOKEN_HASH_PATTERN } from '../../src/models/constants.js';
import { Invitation, Membership, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { outbox } from '../../src/services/email/emailService.js';
import { INVITATION_TTL_MS } from '../../src/services/invitationService.js';
import { hashToken } from '../../src/utils/tokenHash.js';
import { indexes, useTestDatabase } from '../setup/database.js';
import { captureLogs } from '../../src/utils/logger.js';

// Email: in tests sendEmail keeps messages in memory (`outbox`) and never sends them. The
// provider tests switch to production mode with a stubbed fetch, so Resend is never reached.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();

const DAY = 24 * 60 * 60 * 1000;
const FORBIDDEN = { success: false, message: 'Only owners and admins can invite people.' };
const NO_WORKSPACE = { success: false, message: 'Join a workspace first.' };
const UNAVAILABLE = { success: false, message: "We couldn't send the invitations. Try again in a few minutes." };
const SECRETISH = /tokenHash|token|hash|inviter|_id|__v|workspace"|password/i;

let passwordHash;
let logs;
let capture;
const saved = {};
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  outbox.length = 0;
  logs = [];
  for (const level of ['log', 'info', 'warn', 'error']) jest.spyOn(console, level).mockImplementation((...args) => { logs.push(args.map(String).join(' ')); });
  // Every structured log record too, at every level (src/utils/logger.js), as readable lines.
  // The whole line (every field, for the checks that nothing secret is logged) and the message
  // alone (as console.error used to print it).
  capture = captureLogs({ format: 'pretty', onLine: (line, record) => { logs.push(line); if (record.msg) logs.push(record.msg); } });
  for (const name of ['NODE_ENV', 'RESEND_API_KEY', 'EMAIL_FROM']) saved[name] = process.env[name];
});
afterEach(() => {
  capture.stop();
  jest.restoreAllMocks();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const person = (first, n, extra = {}) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
  passwordHash, color: `var(--user-${n})`, verified: true, ...extra,
});
async function signIn(user) {
  const response = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);
  return response.body.data.accessToken;
}
async function workspaceOf(owner, slug, others = []) {
  const workspace = await Workspace.create({ name: `Space ${slug}`, slug, badge: 'SP', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], ...others]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  return workspace;
}
async function team() {
  const [owner, admin, member, viewer] = await Promise.all([person('Tirth', 1), person('Aadarsh', 2), person('Mimansa', 3), person('Priyanka', 4)]);
  const workspace = await workspaceOf(owner, 'team-3', [[admin, 'admin'], [member, 'member'], [viewer, 'viewer']]);
  return { owner, admin, member, viewer, workspace };
}
const invite = (token, invites, extra = {}) => {
  const call = request(app).post('/api/workspace/invites');
  return (token ? call.set('Authorization', `Bearer ${token}`) : call).send(invites === undefined ? extra : { invites, ...extra });
};
const tokenIn = (text) => text.match(/\/invite\/([A-Za-z0-9_-]+)/)[1];
const pending = () => Invitation.find({ status: 'pending' }).select('+tokenHash').sort({ _id: 1 });
const NEW = [{ email: 'newcomer@weintern.example', role: 'member' }];

function useProvider(respond) {
  Object.assign(process.env, { NODE_ENV: 'production', RESEND_API_KEY: 're_test_only_not_a_real_key', EMAIL_FROM: 'SyncSpace <no-reply@syncspace.test>' });
  return jest.spyOn(globalThis, 'fetch').mockImplementation(respond);
}
const sentBody = (fetch, i = 0) => JSON.parse(fetch.mock.calls[i][1].body);

describe('POST /api/workspace/invites: inviting', () => {
  test('an owner invites one person: 201 with only public fields, one pending invitation and one email', async () => {
    const { owner, workspace } = await team();
    const before = Date.now();
    const response = await invite(await signIn(owner), NEW);
    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      success: true,
      message: 'Invitations sent',
      data: { sent: 1, invitations: [{ email: 'newcomer@weintern.example', role: 'member', status: 'invited', expiresAt: expect.any(String) }] },
    });
    const expiresAt = Date.parse(response.body.data.invitations[0].expiresAt);
    expect(expiresAt).toBeGreaterThanOrEqual(before + 7 * DAY);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 7 * DAY);

    const [saved] = await pending();
    expect(saved).toMatchObject({ email: 'newcomer@weintern.example', role: 'member', status: 'pending' });
    expect(String(saved.workspace)).toBe(String(workspace._id));
    expect(String(saved.inviter)).toBe(String(owner._id));

    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ to: 'newcomer@weintern.example', subject: 'Tirth Test invited you to Space team-3 on SyncSpace' });
    expect(outbox[0].text).toContain('as a Member');
    expect(outbox[0].text).toContain('http://localhost:5173/invite/');
  });

  test('stores only the SHA-256 hash of a random token, and never returns or logs either', async () => {
    const { owner } = await team();
    const response = await invite(await signIn(owner), NEW).expect(201);
    const token = tokenIn(outbox[0].text);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 random bytes
    const [saved] = await pending();
    expect(saved.tokenHash).toMatch(TOKEN_HASH_PATTERN);
    expect(saved.tokenHash).toBe(hashToken(token));
    expect((await Invitation.findById(saved._id)).tokenHash).toBeUndefined(); // not selected by default
    const body = JSON.stringify(response.body);
    expect(body).not.toContain(token);
    expect(body).not.toContain(saved.tokenHash);
    expect(body).not.toMatch(SECRETISH);
    expect(logs.join('\n')).not.toContain(token);
  });

  test('gives every invitation its own token', async () => {
    const { owner } = await team();
    await invite(await signIn(owner), [{ email: 'a@weintern.example', role: 'member' }, { email: 'b@weintern.example', role: 'member' }]).expect(201);
    const hashes = (await pending()).map((i) => i.tokenHash);
    expect(new Set(hashes).size).toBe(2);
    expect(hashes).toEqual(outbox.map((m) => hashToken(tokenIn(m.text))).reverse());
  });

  test('invites several people at once, as onboarding does, normalizing and merging repeated rows', async () => {
    const { owner } = await team();
    const response = await invite(await signIn(owner), [
      { email: '  Ada@WeIntern.example ', role: 'admin' },
      { email: 'grace@weintern.example', role: 'viewer' },
      { email: 'ada@weintern.example', role: 'admin' },
    ]).expect(201);
    expect(response.body.data.sent).toBe(2);
    expect(response.body.data.invitations.map(({ email, role, status }) => [email, role, status])).toEqual([
      ['ada@weintern.example', 'admin', 'invited'],
      ['grace@weintern.example', 'viewer', 'invited'],
    ]);
    expect(outbox.map((m) => m.to).sort()).toEqual(['ada@weintern.example', 'grace@weintern.example']);
  });

  test('an admin may invite too', async () => {
    const { admin, workspace } = await team();
    await invite(await signIn(admin), NEW).expect(201);
    const [saved] = await pending();
    expect(String(saved.inviter)).toBe(String(admin._id));
    expect(String(saved.workspace)).toBe(String(workspace._id));
  });

  test('changes no user, workspace or membership', async () => {
    const { owner } = await team();
    const snapshot = async () => JSON.stringify([await User.find().sort({ _id: 1 }).lean(), await Workspace.find().lean(), await Membership.find().sort({ _id: 1 }).lean()]);
    const before = await snapshot();
    await invite(await signIn(owner), NEW).expect(201);
    expect(await snapshot()).toBe(before);
  });

  test('the database keeps at most one pending invitation per workspace and address', async () => {
    expect(await indexes(Invitation)).toContainEqual({
      key: { workspace: 1, email: 1 }, unique: true, expireAfterSeconds: undefined, partialFilterExpression: { status: 'pending' },
    });
  });
});

describe('POST /api/workspace/invites: who may invite', () => {
  test('refuses a request without a valid access token', async () => {
    for (const token of [null, 'not.a.jwt']) {
      const response = await invite(token, NEW);
      expect(response.status).toBe(401);
      expect(response.body).toEqual({ success: false, message: 'Your session has ended. Log in again.' });
    }
    expect(await Invitation.countDocuments()).toBe(0);
  });

  test('refuses an unverified account', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    await User.updateOne({ _id: owner._id }, { verified: false });
    const response = await invite(token, NEW);
    expect(response.status).toBe(403);
    expect(response.body).toEqual({ success: false, message: 'Verify your email before continuing.', data: { unverified: true } });
    expect(await Invitation.countDocuments()).toBe(0);
  });

  test('refuses members and viewers, and sends nothing', async () => {
    const { member, viewer } = await team();
    for (const user of [member, viewer]) {
      const response = await invite(await signIn(user), NEW);
      expect(response.status).toBe(403);
      expect(response.body).toEqual(FORBIDDEN);
    }
    expect(await Invitation.countDocuments()).toBe(0);
    expect(outbox).toHaveLength(0);
  });

  test('refuses someone without an active workspace, or no longer a member of it', async () => {
    const { owner, workspace } = await team();
    const loner = await person('Lone', 5);
    expect((await invite(await signIn(loner), NEW)).body).toEqual(NO_WORKSPACE);
    await Membership.deleteOne({ user: owner._id, workspace: workspace._id });
    expect((await invite(await signIn(owner), NEW)).body).toEqual(NO_WORKSPACE);
    await User.updateOne({ _id: loner._id }, { activeWorkspace: workspace._id }); // points at a workspace they never joined
    expect((await invite(await signIn(loner), NEW)).body).toEqual(NO_WORKSPACE);
    expect(await Invitation.countDocuments()).toBe(0);
  });
});

describe('POST /api/workspace/invites: across workspaces', () => {
  test('ignores workspace, inviter and status fields in the body', async () => {
    const { owner, workspace } = await team();
    const stranger = await person('Stranger', 6);
    const other = await workspaceOf(stranger, 'other');
    const response = await invite(await signIn(owner), [{ ...NEW[0], workspace: String(other._id), inviter: String(stranger._id), status: 'accepted' }], {
      workspaceId: String(other._id), workspace: String(other._id), inviterId: String(stranger._id),
    }).expect(201);
    const [saved] = await pending();
    expect(String(saved.workspace)).toBe(String(workspace._id));
    expect(String(saved.inviter)).toBe(String(owner._id));
    expect(Object.keys(response.body.data.invitations[0]).sort()).toEqual(['email', 'expiresAt', 'role', 'status']);
  });

  test("an owner elsewhere cannot use that role while active in a workspace where they are a member", async () => {
    const { member } = await team();
    const side = await Workspace.create({ name: 'Side', slug: 'side', badge: 'SI', owner: member._id });
    await Membership.create({ user: member._id, workspace: side._id, role: 'owner' }); // active workspace stays team-3
    const response = await invite(await signIn(member), NEW, { workspaceId: String(side._id) });
    expect(response.body).toEqual(FORBIDDEN);
    expect(await Invitation.countDocuments()).toBe(0);
  });

  test('members and pending invitations of another workspace do not count', async () => {
    const { owner, workspace } = await team();
    const stranger = await person('Stranger', 6);
    const other = await workspaceOf(stranger, 'other');
    await invite(await signIn(stranger), [{ email: 'mimansa@team3.dev', role: 'admin' }, NEW[0]]).expect(201);
    // Mimansa is a member of team-3, not of "other"; the newcomer is pending in "other" only.
    const response = await invite(await signIn(owner), NEW).expect(201);
    expect(response.body.data.invitations[0].status).toBe('invited');
    expect(await Invitation.countDocuments({ workspace: workspace._id })).toBe(1);
    expect(await Invitation.countDocuments({ workspace: other._id })).toBe(2);
  });
});

describe('POST /api/workspace/invites: invalid input', () => {
  const many = Array.from({ length: 21 }, (_, i) => ({ email: `p${i}@weintern.example`, role: 'member' }));
  test.each([
    [undefined, 'Add at least one email address.'],
    [[], 'Add at least one email address.'],
    ['ada@weintern.example', 'Check the form and try again.'],
    [{ email: 'ada@weintern.example', role: 'member' }, 'Check the form and try again.'],
    [many, 'Invite up to 20 people at a time.'],
    [[null], 'Check the form and try again.'],
    [['ada@weintern.example'], 'Check the form and try again.'],
    [[{ email: 5, role: 'member' }], 'Check the form and try again.'],
    [[{ email: { $gt: '' }, role: 'member' }], 'Check the form and try again.'],
    [[{ email: 'ada@weintern.example' }], 'Check the form and try again.'],
    [[{ email: 'ada@weintern', role: 'member' }], 'Check this email address: ada@weintern'],
    [[{ email: '   ', role: 'member' }], 'Check this email address: '],
    [[{ email: `${'a'.repeat(250)}@x.dev`, role: 'member' }], `Check this email address: ${'a'.repeat(57)}...`],
    [[{ email: 'ada@weintern.example', role: 'owner' }], "An invitation can't make someone an Owner. Choose Admin, Member or Viewer."],
    [[{ email: 'ada@weintern.example', role: 'superadmin' }], 'Choose Admin, Member or Viewer for each person.'],
    [[{ email: 'ada@weintern.example', role: 'Member' }], 'Choose Admin, Member or Viewer for each person.'],
    [[{ email: 'ada@weintern.example', role: 'member' }, { email: 'ADA@weintern.example', role: 'viewer' }], 'ada@weintern.example is listed twice with different roles.'],
    [[NEW[0], { email: 'bad', role: 'member' }], 'Check this email address: bad'],
  ])('refuses %j with 400, and invites nobody', async (invites, message) => {
    const { owner } = await team();
    const response = await invite(await signIn(owner), invites);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ success: false, message });
    expect(await Invitation.countDocuments()).toBe(0);
    expect(outbox).toHaveLength(0);
  });

  test('refuses an invitation to yourself, in any letter case', async () => {
    const { owner, admin } = await team();
    for (const [user, email] of [[owner, ' Tirth@TEAM3.dev '], [admin, 'aadarsh@team3.dev']]) {
      const response = await invite(await signIn(user), [NEW[0], { email, role: 'admin' }]);
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ success: false, message: "You can't invite yourself." });
    }
    expect(await Invitation.countDocuments()).toBe(0);
  });
});

describe('POST /api/workspace/invites: members and repeats', () => {
  test('refuses to invite an existing member with 409', async () => {
    const { owner } = await team();
    const response = await invite(await signIn(owner), [{ email: 'Mimansa@team3.dev', role: 'admin' }]);
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ success: false, message: 'That person is already a member of this workspace.' });
    const all = await invite(await signIn(owner), [{ email: 'mimansa@team3.dev', role: 'admin' }, { email: 'priyanka@team3.dev', role: 'member' }]);
    expect(all.body).toEqual({ success: false, message: 'Everyone on the list is already a member of this workspace.' });
    expect(await Invitation.countDocuments()).toBe(0);
    expect(outbox).toHaveLength(0);
  });

  test('in a mixed list, reports members with their current role and invites the rest', async () => {
    const { owner } = await team();
    const response = await invite(await signIn(owner), [{ email: 'mimansa@team3.dev', role: 'admin' }, NEW[0]]).expect(201);
    expect(response.body.data).toEqual({
      sent: 1,
      invitations: [
        { email: 'mimansa@team3.dev', role: 'member', status: 'already_member' },
        { email: 'newcomer@weintern.example', role: 'member', status: 'invited', expiresAt: expect.any(String) },
      ],
    });
  });

  test('treats an address with an account that is not a member exactly like one without', async () => {
    const { owner } = await team();
    await person('Outsider', 7);
    const token = await signIn(owner);
    const withAccount = await invite(token, [{ email: 'outsider@team3.dev', role: 'member' }]).expect(201);
    const without = await invite(token, [{ email: 'nobody@team3.dev', role: 'member' }]).expect(201);
    const shape = (r) => JSON.stringify(r.body).replace(/"email":"[^"]+"/, '').replace(/"expiresAt":"[^"]+"/, '');
    expect(shape(withAccount)).toBe(shape(without));
    expect(outbox[1].text.replace('outsider', 'X')).toBe(outbox[0].text.replace('nobody', 'X').replace(tokenIn(outbox[0].text), tokenIn(outbox[1].text)));
  });

  test('a repeat answers 200 with the existing invitation, creates nothing and sends no second email', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    const first = await invite(token, NEW).expect(201);
    const again = await invite(token, [{ email: 'NEWCOMER@weintern.example', role: 'viewer' }]);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({
      success: true,
      message: 'OK',
      data: { sent: 0, invitations: [{ ...first.body.data.invitations[0], status: 'already_invited' }] }, // the original role and expiry
    });
    expect(await Invitation.countDocuments()).toBe(1);
    expect(outbox).toHaveLength(1);
  });

  test('concurrent identical submissions create one invitation and send one email', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    const responses = await Promise.all(Array.from({ length: 5 }, () => invite(token, NEW)));
    const statuses = responses.map((r) => r.body.data.invitations[0].status).sort();
    expect(statuses).toEqual(['already_invited', 'already_invited', 'already_invited', 'already_invited', 'invited']);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(await Invitation.countDocuments({ status: 'pending' })).toBe(1);
    expect(outbox).toHaveLength(1);
  });

  test('an owner and an admin inviting the same person at once still make one invitation', async () => {
    const { owner, admin } = await team();
    const [a, b] = await Promise.all([invite(await signIn(owner), NEW), invite(await signIn(admin), NEW)]);
    expect([a.body.data.sent, b.body.data.sent].sort()).toEqual([0, 1]);
    expect(await Invitation.countDocuments()).toBe(1);
  });

  test('an expired invitation is replaced by a new one with a new token', async () => {
    const { owner, workspace } = await team();
    const token = await signIn(owner);
    await invite(token, NEW).expect(201);
    const [old] = await pending();
    await Invitation.updateOne({ _id: old._id }, { expiresAt: new Date(Date.now() - 1000) }); // the TTL job has not run yet
    const response = await invite(token, NEW).expect(201);
    expect(response.body.data.invitations[0].status).toBe('invited');
    const now = await Invitation.find({ workspace: workspace._id }).select('+tokenHash');
    expect(now).toHaveLength(1);
    expect(now[0].tokenHash).not.toBe(old.tokenHash);
    expect(now[0].isUsable()).toBe(true);
  });

  test.each(['revoked', 'declined', 'accepted'])('a %s invitation stays as it was, unusable, and a new one can be sent', async (status) => {
    const { owner } = await team();
    const token = await signIn(owner);
    await invite(token, NEW).expect(201);
    const [old] = await pending();
    await Invitation.updateOne({ _id: old._id }, { status });
    await invite(token, NEW).expect(201);
    const kept = await Invitation.findById(old._id).select('+tokenHash');
    expect(kept.status).toBe(status);
    expect(kept.tokenHash).toBe(old.tokenHash);
    expect(kept.isUsable()).toBe(false);
    expect(await Invitation.countDocuments({ status: 'pending' })).toBe(1);
  });

  test('has its own per-IP limit of 20 requests an hour', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    for (let i = 0; i < 20; i += 1) await invite(token, []).expect(400);
    const response = await invite(token, NEW);
    expect(response.status).toBe(429);
    expect(await Invitation.countDocuments()).toBe(0);
  });
});

describe('POST /api/workspace/invites: email delivery', () => {
  test('production: sends through Resend with the link, and stores the hash of that link', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    const fetch = useProvider(async () => new Response('{}', { status: 200 }));
    await invite(token, NEW).expect(201);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('https://api.resend.com/emails');
    const sent = sentBody(fetch);
    expect(sent).toMatchObject({ from: 'SyncSpace <no-reply@syncspace.test>', to: ['newcomer@weintern.example'] });
    expect((await pending())[0].tokenHash).toBe(hashToken(tokenIn(sent.text)));
    expect(outbox).toHaveLength(0);
  });

  test('production: a refused email leaves no pending invitation, answers 503 and logs no token', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    const fetch = useProvider(async () => new Response('{"message":"bad"}', { status: 500 }));
    const response = await invite(token, NEW);
    expect(response.status).toBe(503);
    expect(response.body).toEqual(UNAVAILABLE);
    expect(await Invitation.countDocuments()).toBe(0);
    const link = tokenIn(sentBody(fetch).text);
    expect(logs).toContain('Email "Tirth Test invited you to Space team-3 on SyncSpace" to n***@weintern.example failed: Resend refused the email (HTTP 500).');
    expect(logs.join('\n')).not.toContain(link);
    expect(logs.join('\n')).not.toContain(hashToken(link));
    // Nothing blocks a second try once email works again.
    fetch.mockImplementation(async () => new Response('{}', { status: 200 }));
    await invite(token, NEW).expect(201);
  });

  test('production: when some emails fail, the others are still sent and each result says which', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    useProvider(async (url, options) => new Response('{}', { status: JSON.parse(options.body).to[0].startsWith('fail') ? 502 : 200 }));
    const response = await invite(token, [NEW[0], { email: 'fail@weintern.example', role: 'viewer' }]).expect(201);
    expect(response.body.data.sent).toBe(1);
    expect(response.body.data.invitations.map((i) => i.status)).toEqual(['invited', 'failed']);
    expect(response.body.data.invitations[1]).toEqual({ email: 'fail@weintern.example', role: 'viewer', status: 'failed' });
    expect((await pending()).map((i) => i.email)).toEqual(['newcomer@weintern.example']);
  });

  test('production without email settings: fails safely with 503 and logs which settings are missing', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    const fetch = useProvider(async () => new Response('{}', { status: 200 }));
    Object.assign(process.env, { RESEND_API_KEY: '', EMAIL_FROM: '' });
    const response = await invite(token, NEW);
    expect(response.body).toEqual(UNAVAILABLE);
    expect(fetch).not.toHaveBeenCalled();
    expect(logs.join('\n')).toContain('Email is not configured: set RESEND_API_KEY and EMAIL_FROM.');
    expect(await Invitation.countDocuments()).toBe(0);
  });

  test('development with RESEND_API_KEY and EMAIL_FROM: sent once through Resend, with no copy in the outbox', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    const fetch = useProvider(async () => new Response('{}', { status: 200 }));
    process.env.NODE_ENV = 'development';
    await invite(token, NEW).expect(201);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('https://api.resend.com/emails');
    const sent = sentBody(fetch);
    expect(sent).toMatchObject({ from: 'SyncSpace <no-reply@syncspace.test>', to: ['newcomer@weintern.example'] });
    expect((await pending())[0].tokenHash).toBe(hashToken(tokenIn(sent.text)));
    expect(outbox).toHaveLength(0);
  });

  test('development with Resend refusing: 503, no invitation left, nothing put in the outbox instead, no token logged', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    const fetch = useProvider(async () => new Response('{"message":"The gmail.com domain is not verified"}', { status: 403 }));
    process.env.NODE_ENV = 'development';
    expect((await invite(token, NEW)).body).toEqual(UNAVAILABLE);
    expect(await Invitation.countDocuments()).toBe(0);
    expect(outbox).toHaveLength(0);
    expect(logs).toContain('Email "Tirth Test invited you to Space team-3 on SyncSpace" to n***@weintern.example failed: Resend refused the email (HTTP 403).');
    expect(logs.join('\n')).not.toContain(tokenIn(sentBody(fetch).text));
    expect(logs.join('\n')).not.toContain('re_test_only_not_a_real_key');
  });

  test('development with EMAIL_FROM blank (only the key set): kept in the outbox, Resend never called', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    const fetch = useProvider(async () => new Response('{}', { status: 200 }));
    Object.assign(process.env, { NODE_ENV: 'development', EMAIL_FROM: '' });
    await invite(token, NEW).expect(201);
    expect(fetch).not.toHaveBeenCalled();
    expect(outbox).toHaveLength(1);
  });

  test('if removing an undelivered invitation fails, the error is logged and the result is still "failed"', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    useProvider(async () => new Response('{}', { status: 500 }));
    jest.spyOn(Invitation, 'deleteOne').mockRejectedValueOnce(new Error('connection reset'));
    expect((await invite(token, NEW)).body).toEqual(UNAVAILABLE);
    expect(logs.some((line) => /^Could not remove an undelivered invitation \([a-f0-9]{24}\): connection reset$/.test(line))).toBe(true);
  });
});

describe('POST /api/workspace/invites: unexpected database errors', () => {
  test('are hidden behind a 500', async () => {
    const { owner } = await team();
    jest.spyOn(Invitation, 'create').mockRejectedValueOnce(Object.assign(new Error('E11000 tokenHash'), { code: 11000, keyPattern: { tokenHash: 1 } }));
    const response = await invite(await signIn(owner), NEW);
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  });

  test('a clash whose pending invitation vanished before it could be read is still reported as already invited', async () => {
    const { owner } = await team();
    const token = await signIn(owner);
    await invite(token, NEW).expect(201);
    jest.spyOn(Invitation, 'findOne').mockResolvedValueOnce(null);
    const response = await invite(token, NEW).expect(200);
    expect(response.body.data.invitations).toEqual([{ email: 'newcomer@weintern.example', role: 'member', status: 'already_invited' }]);
  });

  test('the TTL in the service matches the 7 days promised in the email', () => {
    expect(INVITATION_TTL_MS).toBe(7 * DAY);
  });
});
