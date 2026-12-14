import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Invitation, Membership, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { outbox } from '../../src/services/email/emailService.js';
import { INVITATION_GONE, INVITATION_TTL_MS } from '../../src/services/invitationService.js';
import { createToken, hashToken } from '../../src/utils/tokenHash.js';
import { useTestDatabase } from '../setup/database.js';
import { captureLogs } from '../../src/utils/logger.js';

// GET /api/invites/:token and POST /api/invites/:token/decline: the invitation link, with no
// sign-in, in the shape of the mock (client/src/mocks/handlers/auth.js).
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();

const GONE = { success: false, message: INVITATION_GONE };
const MINUTE = 60 * 1000;

let passwordHash;
let logs;
let capture;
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
  // Anything written straight to stdout or stderr is kept too.
  for (const stream of [process.stdout, process.stderr]) jest.spyOn(stream, 'write').mockImplementation((chunk) => { logs.push(String(chunk)); return true; });
});
afterEach(() => { capture.stop(); jest.restoreAllMocks(); });

const person = (first, n) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
  passwordHash, color: `var(--user-${n})`, verified: true,
});
async function team() {
  const owner = await person('Tirth', 1);
  const workspace = await Workspace.create({ name: 'Team 3 · Weintern', slug: 'team-3', badge: 'T3', owner: owner._id });
  await Membership.create({ user: owner._id, workspace: workspace._id, role: 'owner' });
  await User.updateOne({ _id: owner._id }, { activeWorkspace: workspace._id });
  return { owner, workspace };
}
// An invitation in any state, with a token known to the test.
async function invitation({ owner, workspace }, fields = {}) {
  const token = createToken();
  const doc = await Invitation.create({
    tokenHash: hashToken(token), workspace: workspace._id, inviter: owner._id, email: 'newcomer@weintern.example',
    role: 'member', expiresAt: new Date(Date.now() + INVITATION_TTL_MS), ...fields,
  });
  return { token, id: doc._id, hash: hashToken(token) };
}
const read = (token) => request(app).get(`/api/invites/${encodeURIComponent(token)}`);
const decline = (token) => request(app).post(`/api/invites/${encodeURIComponent(token)}/decline`);
const statusOf = async (id) => (await Invitation.findById(id)).status;
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

describe('GET /api/invites/:token', () => {
  test('a pending invitation: 200 with exactly the public details, no sign-in needed', async () => {
    const t = await team();
    const { token, hash, id } = await invitation(t, { role: 'viewer' });
    const response = await read(token).expect(200);
    const invite = await Invitation.findById(id);
    expect(response.body).toEqual({
      success: true,
      message: 'OK',
      data: {
        email: 'newcomer@weintern.example',
        role: 'viewer',
        expiresAt: invite.expiresAt.toISOString(),
        workspace: { name: 'Team 3 · Weintern', badge: 'T3' },
        inviter: { id: String(t.owner._id), name: 'Tirth Test', firstName: 'Tirth', initials: 'TT', email: 'tirth@team3.dev', color: 'var(--user-1)' },
      },
    });
    const text = JSON.stringify(response.body);
    for (const secret of [token, hash, String(id), String(t.workspace._id), 'tokenHash', 'passwordHash', 'status', 'pending']) expect(text).not.toContain(secret);
    expect(await statusOf(id)).toBe('pending'); // reading changes nothing
  });

  test('works with the token from a real invitation email', async () => {
    const t = await team();
    const login = await request(app).post('/api/auth/login').send({ email: t.owner.email, password: PASSWORD }).expect(200);
    await request(app).post('/api/workspace/invites').set('Authorization', `Bearer ${login.body.data.accessToken}`)
      .send({ invites: [{ email: 'ada@example.com', role: 'admin' }] }).expect(201);
    const token = outbox[0].text.match(/\/invite\/([A-Za-z0-9_-]+)/)[1];
    const response = await read(token).expect(200);
    expect(response.body.data).toMatchObject({ email: 'ada@example.com', role: 'admin', workspace: { name: 'Team 3 · Weintern', badge: 'T3' } });
  });

  test('a sign-in is irrelevant: the same answer with an access token of someone else', async () => {
    const t = await team();
    const { token } = await invitation(t);
    const login = await request(app).post('/api/auth/login').send({ email: t.owner.email, password: PASSWORD }).expect(200);
    const signedIn = await read(token).set('Authorization', `Bearer ${login.body.data.accessToken}`).expect(200);
    const anonymous = await read(token).expect(200);
    expect(signedIn.body).toEqual(anonymous.body);
  });

  test.each([
    ['unknown', () => createToken()],
    ['too short', () => 'abc'],
    ['too long', () => 'a'.repeat(201)],
    ['with other characters', () => `${createToken().slice(0, 30)}!*$`],
    ['with a space', () => `${createToken().slice(0, 30)} x`],
  ])('an %s token: 404 with the same message', async (_, make) => {
    await invitation(await team());
    const response = await read(make()).expect(404);
    expect(response.body).toEqual(GONE);
  });

  test.each(['declined', 'accepted', 'revoked'])('a %s invitation: 404 with the same message', async (status) => {
    const { token, id } = await invitation(await team(), { status });
    expect((await read(token).expect(404)).body).toEqual(GONE);
    expect(await statusOf(id)).toBe(status);
  });

  test('an expired invitation MongoDB has not removed yet (the TTL gap): 404', async () => {
    const { token, id } = await invitation(await team(), { expiresAt: new Date(Date.now() - 1000) });
    expect(await Invitation.exists({ _id: id })).toBeTruthy();
    expect((await read(token).expect(404)).body).toEqual(GONE);
  });

  test('the expiry boundary: usable just before, refused at and after expiresAt', async () => {
    const t = await team();
    const soon = await invitation(t, { expiresAt: new Date(Date.now() + MINUTE) });
    await read(soon.token).expect(200);
    const at = new Date(Date.now() + 2 * MINUTE);
    const boundary = await invitation(t, { email: 'edge@weintern.example', expiresAt: at });
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'], now: at });
    try {
      expect((await read(boundary.token).expect(404)).body).toEqual(GONE); // expiresAt itself is too late
      expect((await decline(boundary.token).expect(404)).body).toEqual(GONE);
    } finally {
      jest.useRealTimers();
    }
    expect(await statusOf(boundary.id)).toBe('pending');
  });

  test('an invitation whose workspace no longer exists: 404', async () => {
    const t = await team();
    const { token } = await invitation(t);
    await Workspace.deleteOne({ _id: t.workspace._id });
    expect((await read(token).expect(404)).body).toEqual(GONE);
  });

  test('an invitation whose inviter no longer exists: 404', async () => {
    const t = await team();
    const admin = await person('Aadarsh', 2);
    const { token } = await invitation(t, { inviter: admin._id });
    await read(token).expect(200);
    await User.deleteOne({ _id: admin._id });
    expect((await read(token).expect(404)).body).toEqual(GONE);
  });
});

describe('POST /api/invites/:token/decline', () => {
  test('declines a pending invitation: 200 with null, and only that invitation changes', async () => {
    const t = await team();
    const mine = await invitation(t);
    const other = await invitation(t, { email: 'someone@weintern.example' });
    const response = await decline(mine.token).expect(200);
    expect(response.body).toEqual({ success: true, message: 'OK', data: null });
    expect(await statusOf(mine.id)).toBe('declined');
    expect(await statusOf(other.id)).toBe('pending');
    expect(await Membership.countDocuments()).toBe(1); // nobody joined anything
  });

  test('a repeat, and reading it afterwards: 404 with the same message', async () => {
    const { token, id } = await invitation(await team());
    await decline(token).expect(200);
    expect((await decline(token).expect(404)).body).toEqual(GONE);
    expect((await read(token).expect(404)).body).toEqual(GONE);
    expect(await statusOf(id)).toBe('declined');
  });

  test('a declined invitation can never be accepted: it is no longer usable, and a new invitation gets a new link', async () => {
    const t = await team();
    const invitee = await person('Ada', 2);
    const { token, id } = await invitation(t, { email: invitee.email });
    await decline(token).expect(200);
    const stored = await Invitation.findById(id);
    expect(stored.isUsable()).toBe(false);
    expect(await Invitation.findOne({ tokenHash: hashToken(token), status: 'pending' })).toBeNull();
    // The invited person, signed in, cannot accept it: the same 404, and nothing changes.
    const login = await request(app).post('/api/auth/login').send({ email: invitee.email, password: PASSWORD }).expect(200);
    const accept = await request(app).post(`/api/invites/${token}/accept`).set('Authorization', `Bearer ${login.body.data.accessToken}`);
    expect(accept.status).toBe(404);
    expect(accept.body).toEqual(GONE);
    expect(await statusOf(id)).toBe('declined');
    expect(await Membership.exists({ user: invitee._id })).toBeNull();
    expect((await User.findById(invitee._id)).activeWorkspace).toBeNull();
    // The partial unique index allows inviting the same address again, with a different token.
    const again = await invitation(t, { email: invitee.email });
    await read(again.token).expect(200);
    await read(token).expect(404);
  });

  test.each([
    ['unknown', () => createToken(), null],
    ['malformed', () => 'abc', null],
    ['accepted', null, 'accepted'],
    ['revoked', null, 'revoked'],
  ])('an %s invitation: 404, nothing changes', async (_, make, status) => {
    const created = await invitation(await team(), status ? { status } : {});
    const response = await decline(make ? make() : created.token).expect(404);
    expect(response.body).toEqual(GONE);
    expect(await statusOf(created.id)).toBe(status ?? 'pending');
  });

  test('an expired invitation in the TTL gap: 404, and it stays as it was', async () => {
    const { token, id } = await invitation(await team(), { expiresAt: new Date(Date.now() - 1000) });
    expect((await decline(token).expect(404)).body).toEqual(GONE);
    expect(await statusOf(id)).toBe('pending');
  });

  test('ten declines at once: exactly one succeeds, the others get 404', async () => {
    const { token, id } = await invitation(await team());
    const responses = await Promise.all(Array.from({ length: 10 }, () => decline(token)));
    expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 404).every((r) => r.body.message === INVITATION_GONE)).toBe(true);
    expect(responses.filter((r) => r.status === 404)).toHaveLength(9);
    expect(await statusOf(id)).toBe('declined');
  });

  test('a body is ignored, and no sign-in is needed', async () => {
    const { token, id } = await invitation(await team());
    await decline(token).send({ status: 'accepted', email: 'x@example.com' }).expect(200);
    expect(await statusOf(id)).toBe('declined');
  });
});

describe('invitation links: rate limiting', () => {
  test('20 requests per IP in 15 minutes, reading and declining together; then 429', async () => {
    const { token } = await invitation(await team());
    for (let i = 0; i < 19; i += 1) await read(token).expect(200);
    await decline(createToken()).expect(404); // the 20th
    const limited = await read(token);
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({ success: false, message: 'Too many requests. Please try again later.' });
    expect((await decline(token)).status).toBe(429);
  });

  test('its own count: using it up does not limit verification or reset links', async () => {
    const { token } = await invitation(await team());
    for (let i = 0; i < 21; i += 1) await read(token);
    const verify = await request(app).post('/api/auth/verify').send({ token: createToken() });
    expect(verify.status).not.toBe(429);
    const reset = await request(app).post('/api/auth/reset').send({ token: createToken(), password: 'a-new-password-123' });
    expect(reset.status).not.toBe(429);
  });
});

describe('invitation links: logs', () => {
  test('neither the token nor its hash appears in any log; the request log shows the route template', async () => {
    const t = await team();
    const { token, hash } = await invitation(t);
    await read(token).expect(200);
    await read(createToken()).expect(404);
    await decline(token).set('Referer', `http://localhost:5173/invite/${token}`).expect(200);
    await decline(token).expect(404);
    await settle();
    const text = logs.join('\n');
    expect(text).toContain('GET /api/invites/:token 200');
    expect(text).toContain('POST /api/invites/:token/decline 200');
    expect(text).not.toContain(token);
    expect(text).not.toContain(hash);
  });

  test('an unexpected database error: 500 without details, and nothing secret logged', async () => {
    const { token, hash } = await invitation(await team());
    jest.spyOn(Invitation, 'findOne').mockRejectedValueOnce(new Error('connection reset'));
    const response = await read(token).expect(500);
    expect(response.body).toEqual({ success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    jest.spyOn(Invitation, 'findOneAndUpdate').mockRejectedValueOnce(new Error('connection reset'));
    await decline(token).expect(500);
    await settle();
    const text = logs.join('\n');
    expect(text).toContain('connection reset');
    expect(text).not.toContain(token);
    expect(text).not.toContain(hash);
  });
});
