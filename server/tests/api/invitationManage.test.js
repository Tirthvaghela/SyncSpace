import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Invitation, Membership, MutationRecord, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { outbox } from '../../src/services/email/emailService.js';
import { invitationEmail, link, verificationEmail } from '../../src/services/email/messages.js';
import {
  INVITATION_CHANGED, INVITATION_TTL_MS, INVITATION_UNKNOWN, MANAGERS_ONLY, NOT_PENDING, RESEND_FAILED,
} from '../../src/services/invitationService.js';
import { createToken, hashToken } from '../../src/utils/tokenHash.js';
import { useTestDatabase } from '../setup/database.js';
import { captureLogs } from '../../src/utils/logger.js';

// Pending invitations: listing, resending with a new link, and revoking
// (GET /api/workspace/invitations, POST …/:id/resend, DELETE …/:id), and the links in emails.
// Standalone database (invitationManageTransactions.test.js covers transactions). In tests the
// transport keeps emails in memory; the provider tests stub fetch, so nothing is ever sent.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(30_000);

const DAY = 24 * 60 * 60 * 1000;
const err = (message) => ({ success: false, message });
let passwordHash;
let logs;
let capture;
let seq = 0;
const mid = () => { seq += 1; return `m_inv_${seq}`; };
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
  for (const name of ['NODE_ENV', 'RESEND_API_KEY', 'EMAIL_FROM', 'CLIENT_URL']) saved[name] = process.env[name];
});
afterEach(() => {
  capture.stop();
  jest.restoreAllMocks();
  Object.assign(process.env, saved);
});

let colour = 0;
const person = (first, extra = {}) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
  passwordHash, color: `var(--user-${(colour++ % 8) + 1})`, verified: true, ...extra,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const authed = (call, token) => (token ? call.set('Authorization', `Bearer ${token}`) : call);
const api = {
  list: (token) => authed(request(app).get('/api/workspace/invitations'), token),
  resend: (token, id, body = { clientMutationId: mid() }) => authed(request(app).post(`/api/workspace/invitations/${id}/resend`), token).send(body),
  revoke: (token, id, body = { clientMutationId: mid() }) => authed(request(app).delete(`/api/workspace/invitations/${id}`), token).send(body),
  invite: (token, invites) => authed(request(app).post('/api/workspace/invites'), token).send({ invites }),
  link: (token) => request(app).get(`/api/invites/${token}`),
  accept: (token, access) => authed(request(app).post(`/api/invites/${token}/accept`), access),
};
const tokenIn = (text) => text.match(/\/invite\/([A-Za-z0-9_-]+)/)[1];
const stored = (id) => Invitation.findById(id).select('+tokenHash');

// Owner, admin, member and Viewer of team-3; an owner of another workspace; and Ada, who has an
// account and no workspace, invited by the owner as a Member.
// A resend waits 10 minutes after the last email (RESEND_COOLDOWN_MS): moves an invitation's last
// email 11 minutes into the past, as if that time had gone by.
async function sendable(id) {
  const { expiresAt } = await Invitation.findById(id, { expiresAt: 1 });
  await Invitation.updateOne({ _id: id }, { $set: { expiresAt: new Date(expiresAt.getTime() - 11 * 60 * 1000) } });
}

async function team() {
  const [owner, admin, member, viewer, other, ada] = await Promise.all(['Tirth', 'Aadarsh', 'Mimansa', 'Priyanka', 'Olivia', 'Ada'].map((n) => person(n)));
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [admin, 'admin'], [member, 'member'], [viewer, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const elsewhere = await Workspace.create({ name: 'Elsewhere', slug: 'elsewhere', badge: 'EL', owner: other._id });
  await Membership.create({ user: other._id, workspace: elsewhere._id, role: 'owner' });
  await User.updateOne({ _id: other._id }, { activeWorkspace: elsewhere._id });
  const tokens = Object.fromEntries(await Promise.all(Object.entries({ owner, admin, member, viewer, other, ada }).map(async ([k, u]) => [k, await signIn(u)])));
  await api.invite(tokens.owner, [{ email: 'ada@team3.dev', role: 'member' }]).expect(201);
  const first = tokenIn(outbox[0].text);
  const invitation = await Invitation.findOne({ email: 'ada@team3.dev' });
  outbox.length = 0;
  await sendable(invitation._id);
  return { owner, admin, member, viewer, other, ada, workspace, elsewhere, tokens, first, id: String(invitation._id) };
}

function useProvider(respond) {
  Object.assign(process.env, { NODE_ENV: 'production', RESEND_API_KEY: 're_test_only_not_a_real_key', EMAIL_FROM: 'SyncSpace <no-reply@syncspace.test>' });
  return jest.spyOn(globalThis, 'fetch').mockImplementation(respond);
}
const noSecrets = (value) => {
  const text = JSON.stringify(value);
  expect(text).not.toMatch(/tokenHash|"token"|_id|__v/);
};

// ---------------------------------------------------------------------------------------------

describe('GET /api/workspace/invitations', () => {
  test('owners and admins see the usable invitations, newest first, with no token or hash', async () => {
    const t = await team();
    await api.invite(t.tokens.admin, [{ email: 'bea@team3.dev', role: 'viewer' }]).expect(201);
    // Not listed: an expired one, an accepted one, and another workspace's.
    await Invitation.create([
      { tokenHash: hashToken(createToken()), workspace: t.workspace._id, inviter: t.owner._id, email: 'old@team3.dev', role: 'member', expiresAt: new Date(Date.now() - 1000) },
      { tokenHash: hashToken(createToken()), workspace: t.workspace._id, inviter: t.owner._id, email: 'done@team3.dev', role: 'member', status: 'accepted', expiresAt: new Date(Date.now() + DAY) },
      { tokenHash: hashToken(createToken()), workspace: t.elsewhere._id, inviter: t.other._id, email: 'x@team3.dev', role: 'member', expiresAt: new Date(Date.now() + DAY) },
    ]);
    for (const key of ['owner', 'admin']) {
      const { body } = await api.list(t.tokens[key]).expect(200);
      expect(body.data.invitations.map((i) => [i.email, i.role, i.status])).toEqual([['bea@team3.dev', 'viewer', 'pending'], ['ada@team3.dev', 'member', 'pending']]);
      expect(body.data.invitations[1]).toEqual({
        id: t.id, email: 'ada@team3.dev', role: 'member', status: 'pending',
        expiresAt: expect.any(String), invitedAt: expect.any(String), inviterId: String(t.owner._id),
      });
      noSecrets(body);
    }
  });

  test('members and Viewers are refused (403); no session is 401; someone without a workspace 403', async () => {
    const t = await team();
    for (const key of ['member', 'viewer']) expect((await api.list(t.tokens[key]).expect(403)).body).toEqual(err(MANAGERS_ONLY));
    await api.list(null).expect(401);
    expect((await api.list(t.tokens.ada).expect(403)).body).toEqual(err('Join a workspace first.'));
    expect((await api.list(t.tokens.other).expect(200)).body.data.invitations).toEqual([]);
  });
});

describe('POST /api/workspace/invitations/:id/resend', () => {
  test.each(['owner', 'admin'])('%s: a new link is emailed, the old one stops working, only the new hash is stored, and 7 days start again', async (key) => {
    const t = await team();
    const before = await stored(t.id);
    const start = Date.now();
    const { body } = await api.resend(t.tokens[key], t.id).expect(200);
    expect(body.data.invitation).toMatchObject({ id: t.id, email: 'ada@team3.dev', role: 'member', status: 'pending', inviterId: String(t.owner._id) });
    noSecrets(body);

    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ to: 'ada@team3.dev', subject: 'Tirth Test invited you to Team 3 on SyncSpace' });
    expect(outbox[0].text).toContain('as a Member');
    const fresh = tokenIn(outbox[0].text);
    expect(fresh).not.toBe(t.first);
    const after = await stored(t.id);
    expect(after.tokenHash).toBe(hashToken(fresh));
    expect(after.tokenHash).not.toBe(before.tokenHash);
    expect(after.expiresAt.getTime()).toBeGreaterThanOrEqual(start + INVITATION_TTL_MS);
    expect(Date.parse(body.data.invitation.expiresAt)).toBe(after.expiresAt.getTime());
    expect([after.email, after.role, String(after.workspace), String(after.inviter)]).toEqual([before.email, before.role, String(before.workspace), String(before.inviter)]);
    expect(await Invitation.countDocuments()).toBe(1);

    await api.link(t.first).expect(404);
    await api.accept(t.first, t.tokens.ada).expect(404);
    await api.link(fresh).expect(200);
    await api.accept(fresh, t.tokens.ada).expect(200);
    expect(await Membership.exists({ user: t.ada._id, workspace: t.workspace._id, role: 'member' })).toBeTruthy();
    expect(logs.join('\n')).not.toContain(fresh);
  });

  test('members and Viewers are refused, and nothing changes or is sent', async () => {
    const t = await team();
    const before = (await stored(t.id)).tokenHash;
    for (const key of ['member', 'viewer']) expect((await api.resend(t.tokens[key], t.id).expect(403)).body).toEqual(err(MANAGERS_ONLY));
    expect((await stored(t.id)).tokenHash).toBe(before);
    expect(outbox).toEqual([]);
  });

  test('unknown, malformed and other workspaces\' invitations are 404', async () => {
    const t = await team();
    const theirs = await Invitation.create({ tokenHash: hashToken(createToken()), workspace: t.elsewhere._id, inviter: t.other._id, email: 'x@team3.dev', role: 'member', expiresAt: new Date(Date.now() + DAY) });
    for (const id of ['64b7f0c2a1b2c3d4e5f60718', 'not-an-id', String(theirs._id)]) {
      expect((await api.resend(t.tokens.owner, id).expect(404)).body).toEqual(err(INVITATION_UNKNOWN));
    }
    expect(outbox).toEqual([]);
  });

  test.each([
    ['accepted', { status: 'accepted' }], ['declined', { status: 'declined' }], ['revoked', { status: 'revoked' }],
    ['expired', { expiresAt: new Date(Date.now() - 1000) }],
  ])('a %s invitation is 409 and stays as it was', async (_, change) => {
    const t = await team();
    await Invitation.updateOne({ _id: t.id }, change);
    const before = (await stored(t.id)).tokenHash;
    expect((await api.resend(t.tokens.owner, t.id).expect(409)).body).toEqual(err(NOT_PENDING));
    expect((await stored(t.id)).tokenHash).toBe(before);
    expect(outbox).toEqual([]);
  });

  test('the body must be { clientMutationId } only', async () => {
    const t = await team();
    expect((await api.resend(t.tokens.owner, t.id, {}).expect(400)).body).toEqual(err('Every change needs a valid clientMutationId.'));
    expect((await api.resend(t.tokens.owner, t.id, { clientMutationId: mid(), role: 'admin' }).expect(400)).body).toEqual(err('Unsupported field: role.'));
    expect(outbox).toEqual([]);
  });

  test('a repeat with the same clientMutationId gets the first answer and sends nothing more; a new request sends again', async () => {
    const t = await team();
    const body = { clientMutationId: mid() };
    const first = (await api.resend(t.tokens.owner, t.id, body).expect(200)).body;
    const hash = (await stored(t.id)).tokenHash;
    expect((await api.resend(t.tokens.owner, t.id, body).expect(200)).body).toEqual(first);
    expect(outbox).toHaveLength(1);
    expect((await stored(t.id)).tokenHash).toBe(hash);
    await sendable(t.id);
    await api.resend(t.tokens.owner, t.id).expect(200);
    expect(outbox).toHaveLength(2);
    expect((await stored(t.id)).tokenHash).toBe(hashToken(tokenIn(outbox[0].text)));
  });

  test('five resends at once: exactly one wins and emails; the rest are 409; only the emailed link works', async () => {
    const t = await team();
    const responses = await Promise.all(Array.from({ length: 5 }, (_, i) => api.resend(i % 2 ? t.tokens.admin : t.tokens.owner, t.id).then((r) => r)));
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409]);
    for (const r of responses.filter((x) => x.status === 409)) expect(r.body).toEqual(err(INVITATION_CHANGED));
    expect(outbox).toHaveLength(1);
    expect((await stored(t.id)).tokenHash).toBe(hashToken(tokenIn(outbox[0].text)));
    await api.link(t.first).expect(404);
  });

  test('production: sends through Resend with the new link', async () => {
    const t = await team();
    const fetch = useProvider(async () => new Response('{}', { status: 200 }));
    await api.resend(t.tokens.owner, t.id).expect(200);
    expect(fetch).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(fetch.mock.calls[0][1].body);
    expect(sent).toMatchObject({ to: ['ada@team3.dev'], subject: 'Tirth Test invited you to Team 3 on SyncSpace' });
    expect((await stored(t.id)).tokenHash).toBe(hashToken(tokenIn(sent.text)));
  });

  test('production: a refused email is 503; the earlier link and expiry are put back; the same request can be sent again', async () => {
    const t = await team();
    const before = await stored(t.id);
    useProvider(async () => new Response('{}', { status: 500 }));
    const body = { clientMutationId: mid() };
    expect((await api.resend(t.tokens.owner, t.id, body).expect(503)).body).toEqual(err(RESEND_FAILED));
    const after = await stored(t.id);
    expect(after.tokenHash).toBe(before.tokenHash);
    expect(after.expiresAt.getTime()).toBe(before.expiresAt.getTime());
    expect(await MutationRecord.countDocuments()).toBe(0);
    expect(logs.join('\n')).toContain('a***@team3.dev');
    expect(logs.join('\n')).not.toContain('ada@team3.dev');
    // The earlier link still works, in test mode again; and the same request now succeeds.
    Object.assign(process.env, saved);
    jest.restoreAllMocks();
    await api.link(t.first).expect(200);
    await api.resend(t.tokens.owner, t.id, body).expect(200);
    expect(outbox).toHaveLength(1);
  });

  test('a failed email does not undo a revoke that happened meanwhile', async () => {
    const t = await team();
    useProvider(async () => {
      await Invitation.updateOne({ _id: t.id }, { status: 'revoked' }); // revoked while the email was being sent
      return new Response('{}', { status: 500 });
    });
    await api.resend(t.tokens.owner, t.id).expect(503);
    expect((await stored(t.id)).status).toBe('revoked');
  });

  test('counts towards the inviting limit of 20 emails an hour per IP', async () => {
    const t = await team(); // its invite used one
    for (let i = 0; i < 19; i += 1) {
      await sendable(t.id);
      await api.resend(t.tokens.owner, t.id).expect(200);
    }
    await sendable(t.id);
    await api.resend(t.tokens.owner, t.id).expect(429);
  });
});

describe('accepting with a link that a resend replaced', () => {
  test('a resend between reading the invitation and claiming it: the old link is refused (404), nothing is written', async () => {
    const t = await team();
    const exists = Membership.exists.bind(Membership);
    // Accepting checks memberships just before its claim; the resend lands at that moment.
    jest.spyOn(Membership, 'exists').mockImplementationOnce(async (...args) => {
      await Invitation.updateOne({ _id: t.id }, { tokenHash: hashToken(createToken()) });
      return exists(...args);
    });
    await api.accept(t.first, t.tokens.ada).expect(404);
    expect(await Membership.exists({ user: t.ada._id })).toBeNull();
    expect((await stored(t.id)).status).toBe('pending');
  });
});

describe('DELETE /api/workspace/invitations/:id', () => {
  test.each(['owner', 'admin'])('%s: revoked; the link stops working; the listing drops it; the address can be invited again', async (key) => {
    const t = await team();
    const { body } = await api.revoke(t.tokens[key], t.id).expect(200);
    expect(body.data.invitation).toMatchObject({ id: t.id, email: 'ada@team3.dev', role: 'member', status: 'revoked' });
    noSecrets(body);
    expect((await stored(t.id)).status).toBe('revoked');
    await api.link(t.first).expect(404);
    await api.accept(t.first, t.tokens.ada).expect(404);
    expect((await api.list(t.tokens.owner).expect(200)).body.data.invitations).toEqual([]);
    expect(outbox).toEqual([]);
    expect((await api.invite(t.tokens.owner, [{ email: 'ada@team3.dev', role: 'viewer' }]).expect(201)).body.data.invitations[0].status).toBe('invited');
  });

  test('members and Viewers are refused, and it stays pending', async () => {
    const t = await team();
    for (const key of ['member', 'viewer']) expect((await api.revoke(t.tokens[key], t.id).expect(403)).body).toEqual(err(MANAGERS_ONLY));
    expect((await stored(t.id)).status).toBe('pending');
  });

  test('a repeat gets the first answer; a new request for it is 409; unknown ones 404', async () => {
    const t = await team();
    const body = { clientMutationId: mid() };
    const first = (await api.revoke(t.tokens.owner, t.id, body).expect(200)).body;
    expect((await api.revoke(t.tokens.owner, t.id, body).expect(200)).body).toEqual(first);
    expect((await api.revoke(t.tokens.owner, t.id).expect(409)).body).toEqual(err(NOT_PENDING));
    expect((await api.revoke(t.tokens.owner, '64b7f0c2a1b2c3d4e5f60718').expect(404)).body).toEqual(err(INVITATION_UNKNOWN));
    expect((await api.revoke(t.tokens.other, t.id).expect(404)).body).toEqual(err(INVITATION_UNKNOWN));
  });

  test('accepted, declined and expired invitations cannot be revoked (409)', async () => {
    const t = await team();
    for (const change of [{ status: 'accepted' }, { status: 'declined' }, { status: 'pending', expiresAt: new Date(Date.now() - 1000) }]) {
      await Invitation.updateOne({ _id: t.id }, change);
      expect((await api.revoke(t.tokens.owner, t.id).expect(409)).body).toEqual(err(NOT_PENDING));
    }
  });

  test('when its repeat record cannot be written: 500, it is pending again, and the same request then works (undone by hand)', async () => {
    const t = await team();
    const body = { clientMutationId: mid() };
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
    await api.revoke(t.tokens.owner, t.id, body).expect(500);
    expect((await stored(t.id)).status).toBe('pending');
    await api.link(t.first).expect(200);
    await api.revoke(t.tokens.owner, t.id, body).expect(200);
    expect((await stored(t.id)).status).toBe('revoked');
  });

  test('a revoke and an acceptance at once, repeatedly: exactly one succeeds, and the state matches it', async () => {
    for (let round = 0; round < 6; round += 1) {
      const t = await team();
      const [revoke, accept] = await Promise.all([api.revoke(t.tokens.owner, t.id).then((r) => r), api.accept(t.first, t.tokens.ada).then((r) => r)]);
      const status = (await stored(t.id)).status;
      const member = await Membership.exists({ user: t.ada._id, workspace: t.workspace._id });
      if (revoke.status === 200) {
        expect([accept.status, status, member]).toEqual([404, 'revoked', null]);
      } else {
        expect([revoke.status, accept.status, status]).toEqual([409, 200, 'accepted']);
        expect(member).toBeTruthy();
      }
      await Promise.all([Invitation, Membership, MutationRecord, User, Workspace].map((m) => m.deleteMany({})));
      await Promise.all(rateLimitStores.map((store) => store.resetAll())); // six sign-ins a round
      outbox.length = 0;
    }
  });
});

describe('links in emails', () => {
  test.each([
    ['https://app.syncspace.example', 'https://app.syncspace.example/invite/abc'],
    ['https://app.syncspace.example/', 'https://app.syncspace.example/invite/abc'],
    ['https://app.syncspace.example///', 'https://app.syncspace.example/invite/abc'],
    ['https://example.org/syncspace', 'https://example.org/syncspace/invite/abc'],
    ['https://example.org/syncspace/', 'https://example.org/syncspace/invite/abc'],
    ['http://localhost:5173', 'http://localhost:5173/invite/abc'],
  ])('CLIENT_URL %s → %s', (clientUrl, expected) => {
    process.env.CLIENT_URL = clientUrl;
    expect(link('/invite/abc')).toBe(expected);
    const message = invitationEmail({ to: 'a@b.dev', inviter: { name: 'T' }, workspace: { name: 'W' }, role: 'member', token: 'abc' });
    expect(message.text).toContain(`\n${expected}\n`);
    expect(message.text).not.toMatch(/[^:]\/\/invite/);
  });

  test('other email links are normalised the same way', () => {
    process.env.CLIENT_URL = 'https://app.syncspace.example/';
    expect(verificationEmail({ email: 'a@b.dev', firstName: 'A' }, 'tok').text).toContain('https://app.syncspace.example/verify?token=tok');
  });
});
