import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Invitation, Membership, MutationRecord, Notification, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { outbox } from '../../src/services/email/emailService.js';
import {
  ADMIN_INVITATIONS_BY_OWNER, ADMIN_INVITE_NOT_RESENDABLE, ADMIN_INVITE_UNAPPROVED, ADMIN_INVITES_BY_OWNER, INVITATION_TTL_MS,
} from '../../src/services/invitationService.js';
import { ADMINS_BY_OWNER, OWN_ROLE } from '../../src/services/memberService.js';
import { createToken, hashToken } from '../../src/utils/tokenHash.js';
import { useTestDatabase } from '../setup/database.js';

// Only the owner grants the admin role, by every path: inviting (POST /api/workspace/invites),
// accepting an invitation, re-sending or revoking an admin invitation, and changing a role
// (PATCH /api/workspace/members/:userId, Phase 13). Admins manage members and viewers only.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(30_000);

const err = (message) => ({ success: false, message });
let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_admin_${seq}`; };

beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  outbox.length = 0;
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
});
afterEach(() => jest.restoreAllMocks());

const person = (first, n) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
  passwordHash, color: `var(--user-${n})`, verified: true,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const authed = (call, token) => call.set('Authorization', `Bearer ${token}`);
const api = {
  invite: (token, invites) => authed(request(app).post('/api/workspace/invites'), token).send({ invites }),
  resend: (token, id, clientMutationId = mid()) => authed(request(app).post(`/api/workspace/invitations/${id}/resend`), token).send({ clientMutationId }),
  revoke: (token, id, clientMutationId = mid()) => authed(request(app).delete(`/api/workspace/invitations/${id}`), token).send({ clientMutationId }),
  details: (link) => request(app).get(`/api/invites/${link}`),
  accept: (link, token) => authed(request(app).post(`/api/invites/${link}/accept`), token),
  role: (token, userId, role) => authed(request(app).patch(`/api/workspace/members/${userId}`), token).send({ role, clientMutationId: mid() }),
};
const tokenIn = (text) => text.match(/\/invite\/([A-Za-z0-9_-]+)/)[1];

// Tirth owns team-3, Aadarsh is its admin, Mimansa a member; Ada has an account and no workspace.
async function team() {
  const [owner, admin, member, ada] = await Promise.all([person('Tirth', 1), person('Aadarsh', 2), person('Mimansa', 3), person('Ada', 4)]);
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [admin, 'admin'], [member, 'member']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const [o, a, m, d] = await Promise.all([owner, admin, member, ada].map(signIn));
  return { owner, admin, member, ada, workspace, tokens: { owner: o, admin: a, member: m, ada: d } };
}

// An invitation written straight to the database, as one created before this rule would be.
async function storedInvitation(t, inviter, role, email = t.ada.email) {
  const link = createToken();
  const invitation = await Invitation.create({
    tokenHash: hashToken(link), workspace: t.workspace._id, inviter: inviter._id, email, role,
    // Emailed 11 minutes ago, so it can be re-sent (a resend waits 10 minutes, RESEND_COOLDOWN_MS).
    expiresAt: new Date(Date.now() + INVITATION_TTL_MS - 11 * 60 * 1000),
  });
  return { link, id: String(invitation._id) };
}
const stored = async (id) => Invitation.findById(id).select('+tokenHash');
const roleOf = async (t, user) => (await Membership.findOne({ user: user._id, workspace: t.workspace._id }))?.role ?? null;

describe('inviting: only the owner invites admins', () => {
  test('the owner invites an admin, a member and a viewer', async () => {
    const t = await team();
    const invites = [['new-admin', 'admin'], ['new-member', 'member'], ['new-viewer', 'viewer']].map(([name, role]) => ({ email: `${name}@weintern.example`, role }));
    const { body } = await api.invite(t.tokens.owner, invites).expect(201);
    expect(body.data.invitations.map((i) => [i.role, i.status])).toEqual([['admin', 'invited'], ['member', 'invited'], ['viewer', 'invited']]);
    expect(outbox).toHaveLength(3);
  });

  test('an admin invites members and viewers', async () => {
    const t = await team();
    const { body } = await api.invite(t.tokens.admin, [{ email: 'm@weintern.example', role: 'member' }, { email: 'v@weintern.example', role: 'viewer' }]).expect(201);
    expect(body.data.sent).toBe(2);
    expect((await Invitation.find().sort({ _id: 1 })).map((i) => [i.role, String(i.inviter)])).toEqual([['member', String(t.admin._id)], ['viewer', String(t.admin._id)]]);
  });

  test('an admin inviting an admin is refused with 403: nothing created, no email', async () => {
    const t = await team();
    const response = await api.invite(t.tokens.admin, [{ email: 'boss@weintern.example', role: 'admin' }]);
    expect(response.status).toBe(403);
    expect(response.body).toEqual(err(ADMIN_INVITES_BY_OWNER));
    expect(await Invitation.countDocuments()).toBe(0);
    expect(outbox).toHaveLength(0);
  });

  test('one admin among others refuses the whole request, before anything is created or sent', async () => {
    const t = await team();
    const response = await api.invite(t.tokens.admin, [
      { email: 'm@weintern.example', role: 'member' }, { email: 'boss@weintern.example', role: 'admin' }, { email: 'v@weintern.example', role: 'viewer' },
    ]);
    expect(response.status).toBe(403);
    expect(response.body).toEqual(err(ADMIN_INVITES_BY_OWNER));
    expect(await Invitation.countDocuments()).toBe(0);
    expect(outbox).toHaveLength(0);
  });

  test('an admin asking to make an existing member an admin by invitation is refused too', async () => {
    const t = await team();
    expect((await api.invite(t.tokens.admin, [{ email: t.member.email, role: 'admin' }])).body).toEqual(err(ADMIN_INVITES_BY_OWNER));
    expect(await roleOf(t, t.member)).toBe('member');
  });

  test('unchanged: members cannot invite at all, inviting yourself is 400, and an owner cannot be invited', async () => {
    const t = await team();
    expect((await api.invite(t.tokens.member, [{ email: 'x@weintern.example', role: 'admin' }])).body).toEqual(err('Only owners and admins can invite people.'));
    const self = await api.invite(t.tokens.admin, [{ email: t.admin.email, role: 'admin' }]);
    expect([self.status, self.body]).toEqual([400, err("You can't invite yourself.")]);
    expect((await api.invite(t.tokens.owner, [{ email: 'x@weintern.example', role: 'owner' }])).status).toBe(400);
  });

  test('an admin demoted to member loses inviting entirely', async () => {
    const t = await team();
    await api.role(t.tokens.owner, String(t.admin._id), 'member').expect(200);
    expect((await api.invite(t.tokens.admin, [{ email: 'x@weintern.example', role: 'viewer' }])).status).toBe(403);
  });
});

describe('accepting: an admin invitation makes someone an admin only if the owner sent it', () => {
  test("the owner's admin invitation makes the person an admin", async () => {
    const t = await team();
    await api.invite(t.tokens.owner, [{ email: t.ada.email, role: 'admin' }]).expect(201);
    await api.accept(tokenIn(outbox[0].text), t.tokens.ada).expect(200);
    expect(await roleOf(t, t.ada)).toBe('admin');
  });

  test("an admin's member or viewer invitation still works", async () => {
    const t = await team();
    await api.invite(t.tokens.admin, [{ email: t.ada.email, role: 'viewer' }]).expect(201);
    await api.accept(tokenIn(outbox[0].text), t.tokens.ada).expect(200);
    expect(await roleOf(t, t.ada)).toBe('viewer');
  });

  test('an admin invitation an admin sent earlier is refused with 403 and left exactly as it was', async () => {
    const t = await team();
    const { link, id } = await storedInvitation(t, t.admin, 'admin');
    const before = (await stored(id)).toObject();
    for (let i = 0; i < 2; i += 1) {
      const response = await api.accept(link, t.tokens.ada);
      expect(response.status).toBe(403);
      expect(response.body).toEqual(err(ADMIN_INVITE_UNAPPROVED));
    }
    expect((await stored(id)).toObject()).toEqual(before);
    expect(await Membership.exists({ user: t.ada._id })).toBeNull();
    expect((await User.findById(t.ada._id)).activeWorkspace ?? null).toBeNull();
    expect(await Notification.countDocuments()).toBe(0);
    // Still readable, and the owner can revoke it; then the link is gone like any other.
    await api.details(link).expect(200);
    await api.revoke(t.tokens.owner, id).expect(200);
    await api.accept(link, t.tokens.ada).expect(404);
  });

  test('the wrong account still gets the wrong-account answer first', async () => {
    const t = await team();
    const { link } = await storedInvitation(t, t.admin, 'admin');
    const response = await api.accept(link, t.tokens.member);
    expect(response.status).toBe(403);
    expect(response.body.message).toBe('This invitation is for ada@team3.dev. Log in with that account to accept it.');
  });

  test('after the refusal, the owner can invite the same person as an admin once the old one is revoked', async () => {
    const t = await team();
    const { id } = await storedInvitation(t, t.admin, 'admin');
    await api.revoke(t.tokens.owner, id).expect(200);
    await api.invite(t.tokens.owner, [{ email: t.ada.email, role: 'admin' }]).expect(201);
    await api.accept(tokenIn(outbox[0].text), t.tokens.ada).expect(200);
    expect(await roleOf(t, t.ada)).toBe('admin');
  });
});

describe('re-sending and revoking: admin invitations are the owner\'s', () => {
  test('an admin re-sends and revokes member and viewer invitations, as before', async () => {
    const t = await team();
    const member = await storedInvitation(t, t.owner, 'member', 'one@weintern.example');
    const viewer = await storedInvitation(t, t.admin, 'viewer', 'two@weintern.example');
    await api.resend(t.tokens.admin, member.id).expect(200);
    await api.revoke(t.tokens.admin, viewer.id).expect(200);
    expect(outbox).toHaveLength(1);
  });

  test("an admin cannot re-send the owner's admin invitation: 403, same link, no email, the request id free again", async () => {
    const t = await team();
    const { link, id } = await storedInvitation(t, t.owner, 'admin');
    const clientMutationId = mid();
    const response = await api.resend(t.tokens.admin, id, clientMutationId);
    expect(response.status).toBe(403);
    expect(response.body).toEqual(err(ADMIN_INVITATIONS_BY_OWNER));
    expect((await stored(id)).tokenHash).toBe(hashToken(link));
    expect(outbox).toHaveLength(0);
    expect(await MutationRecord.countDocuments({ clientMutationId })).toBe(0);
    await api.accept(link, t.tokens.ada).expect(200);
  });

  test("an admin cannot revoke the owner's admin invitation: 403, still pending, the link still works", async () => {
    const t = await team();
    const { link, id } = await storedInvitation(t, t.owner, 'admin');
    const response = await api.revoke(t.tokens.admin, id);
    expect(response.status).toBe(403);
    expect(response.body).toEqual(err(ADMIN_INVITATIONS_BY_OWNER));
    expect((await stored(id)).status).toBe('pending');
    await api.accept(link, t.tokens.ada).expect(200);
    expect(await roleOf(t, t.ada)).toBe('admin');
  });

  test('an admin cannot re-send or revoke an admin invitation another admin sent, either', async () => {
    const t = await team();
    const { id } = await storedInvitation(t, t.admin, 'admin');
    expect((await api.resend(t.tokens.admin, id)).body).toEqual(err(ADMIN_INVITATIONS_BY_OWNER));
    expect((await api.revoke(t.tokens.admin, id)).body).toEqual(err(ADMIN_INVITATIONS_BY_OWNER));
    expect((await stored(id)).status).toBe('pending');
  });

  test('the owner re-sends and revokes their own admin invitations', async () => {
    const t = await team();
    const first = await storedInvitation(t, t.owner, 'admin');
    await api.resend(t.tokens.owner, first.id).expect(200);
    await api.accept(first.link, t.tokens.ada).expect(404); // the old link stops working
    await api.accept(tokenIn(outbox[0].text), t.tokens.ada).expect(200);
    const second = await storedInvitation(t, t.owner, 'admin', 'later@weintern.example');
    await api.revoke(t.tokens.owner, second.id).expect(200);
  });

  test("the owner re-sending an admin's earlier admin invitation is 409 (it could not be accepted), and nothing changes", async () => {
    const t = await team();
    const { link, id } = await storedInvitation(t, t.admin, 'admin');
    const before = (await stored(id)).toObject();
    const response = await api.resend(t.tokens.owner, id);
    expect(response.status).toBe(409);
    expect(response.body).toEqual(err(ADMIN_INVITE_NOT_RESENDABLE));
    expect((await stored(id)).toObject()).toEqual(before);
    expect(outbox).toHaveLength(0);
    expect((await api.accept(link, t.tokens.ada)).body).toEqual(err(ADMIN_INVITE_UNAPPROVED));
  });

  test('admins still see admin invitations in the list', async () => {
    const t = await team();
    await storedInvitation(t, t.owner, 'admin');
    const { body } = await authed(request(app).get('/api/workspace/invitations'), t.tokens.admin).expect(200);
    expect(body.data.invitations.map((i) => i.role)).toEqual(['admin']);
  });
});

describe('changing roles (Phase 13), unchanged', () => {
  test('only the owner makes someone an admin; an admin cannot; nobody changes their own role', async () => {
    const t = await team();
    expect((await api.role(t.tokens.admin, String(t.member._id), 'admin')).body).toEqual(err(ADMINS_BY_OWNER));
    expect(await roleOf(t, t.member)).toBe('member');
    expect((await api.role(t.tokens.admin, String(t.admin._id), 'member')).body).toEqual(err(OWN_ROLE));
    await api.role(t.tokens.owner, String(t.member._id), 'admin').expect(200);
    expect(await roleOf(t, t.member)).toBe('admin');
  });

  test("the owner can't be changed or removed, and can't leave", async () => {
    const t = await team();
    expect((await api.role(t.tokens.admin, String(t.owner._id), 'member')).status).toBe(403);
    expect((await authed(request(app).delete(`/api/workspace/members/${t.owner._id}`), t.tokens.admin).send({ clientMutationId: mid() })).status).toBe(403);
    expect((await authed(request(app).delete(`/api/workspace/members/${t.owner._id}`), t.tokens.owner).send({ clientMutationId: mid() })).status).toBe(403);
    expect(await roleOf(t, t.owner)).toBe('owner');
  });
});
