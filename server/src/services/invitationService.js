import mongoose from 'mongoose';
import { Invitation, Membership, Notification, User, Workspace } from '../models/index.js';
import { publishNotifications } from '../realtime/publish.js';
import { HttpError } from '../utils/httpError.js';
import { publicUser } from '../utils/publicUser.js';
import { createToken, hashToken } from '../utils/tokenHash.js';
import { isTokenShaped } from '../validators/auth.js';
import { sendEmail } from './email/emailService.js';
import { invitationEmail } from './email/messages.js';
import { supportsTransactions } from './workspaceService.js';
import { workspaceAccess } from './boardService.js';
import { allOrNothing } from './cardService.js';
import { claim, repeatOf } from './memberService.js';
import { completeMutation, releaseMutation, requestHash } from './mutationRecords.js';
import { createQuota } from './rateQuotas.js';
import { logger } from '../utils/logger.js';

// The email says "It works for 7 days" (src/services/email/messages.js).
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const INVITERS = ['owner', 'admin'];

// At most 60 invitation emails an hour per workspace, counted per address emailed (a request for
// 20 new addresses takes 20), shared by invitations and resends, on top of the limit per IP on
// the routes (workspaceRoutes.js). Taken atomically before anything is created or sent, so
// concurrent requests on any number of instances never pass it; given back for addresses that
// were not emailed after all (already invited meanwhile, or the email failed). With Redis
// configured but unavailable: 503, before anything is created (src/services/rateQuotas.js).
export const INVITATION_EMAILS_PER_HOUR = 60;
export const invitationEmailQuota = createQuota({ name: 'workspace-invitation-emails', limit: INVITATION_EMAILS_PER_HOUR, windowMs: 60 * 60 * 1000, failClosed: true });
export const INVITATION_LIMIT_REACHED = `This workspace can send up to ${INVITATION_EMAILS_PER_HOUR} invitations an hour. Try again later.`;

// A resend waits 10 minutes after the invitation was last emailed (created or resent). The time
// it was last emailed is its expiry minus the 7 days every email starts again, so no new field is
// needed, and the condition is part of the same atomic update that replaces the link.
export const RESEND_COOLDOWN_MS = 10 * 60 * 1000;
const lastSentBefore = (now) => new Date(now.getTime() + INVITATION_TTL_MS - RESEND_COOLDOWN_MS);
const cooldownLeftMs = (invitation, now) => invitation.expiresAt.getTime() - lastSentBefore(now).getTime();
const resendTooSoon = (ms) => new HttpError(409, `This invitation was sent less than 10 minutes ago. You can send it again in ${Math.max(1, Math.ceil(ms / 60_000))} minute${Math.ceil(ms / 60_000) > 1 ? 's' : ''}.`, { retryAfter: Math.ceil(ms / 1000) });

// Takes `units` invitation emails from the workspace's hour, resolving with the reservation that
// gives unused ones back to where they were counted; 429 when they would pass it.
async function takeInvitationEmails(workspaceId, units) {
  const taken = await invitationEmailQuota.take(String(workspaceId), units);
  if (!taken.allowed) throw new HttpError(429, INVITATION_LIMIT_REACHED, { retryAfter: Math.max(1, Math.ceil(taken.resetMs / 1000)) });
  return taken.reservation;
}

// As for role changes (memberService.js, ADMINS_BY_OWNER): only the owner grants the admin role,
// so only the owner invites, re-sends or revokes an admin invitation, and an admin invitation is
// accepted only if the owner sent it (one an admin sent before this rule is refused, not changed).
export const ADMIN_INVITES_BY_OWNER = 'Only the owner can invite someone as an admin.';
export const ADMIN_INVITATIONS_BY_OWNER = 'Only the owner can send again or revoke an admin invitation.';
export const ADMIN_INVITE_UNAPPROVED = "This invitation can't make you an admin, because the workspace owner didn't send it. Ask the owner for a new invitation.";
export const ADMIN_INVITE_NOT_RESENDABLE = "An admin sent this admin invitation, so it can't be accepted. Revoke it and invite them again.";

// The workspace comes from the session's active workspace, never from the request.
async function invitingWorkspace(user) {
  const id = user.activeWorkspace;
  const [workspace, membership] = id
    ? await Promise.all([Workspace.findById(id), Membership.findOne({ user: user._id, workspace: id })])
    : [];
  if (!workspace || !membership) throw new HttpError(403, 'Join a workspace first.');
  if (!INVITERS.includes(membership.role)) throw new HttpError(403, 'Only owners and admins can invite people.');
  return { workspace, role: membership.role };
}

const publicInvitation = ({ email, role, expiresAt }, status) => ({ email, role, status, expiresAt: expiresAt.toISOString() });
const isPendingClash = (error) => error?.code === 11000 && error.keyPattern?.workspace === 1 && error.keyPattern?.email === 1;

// One address. A single document, so its creation is atomic without a transaction; the
// unique index on pending invitations decides between concurrent requests.
async function inviteOne({ workspace, inviter, email, role }) {
  const now = new Date();
  // An expired invitation stays "pending" until MongoDB's TTL job removes it (about a minute
  // later). Remove it now, as that job would, so it does not block a new one. It is unusable
  // either way.
  await Invitation.deleteMany({ workspace: workspace._id, email, status: 'pending', expiresAt: { $lte: now } });

  const token = createToken();
  let invitation;
  try {
    invitation = await Invitation.create({
      tokenHash: hashToken(token), workspace: workspace._id, inviter: inviter._id, email, role,
      expiresAt: new Date(now.getTime() + INVITATION_TTL_MS),
    });
  } catch (error) {
    if (!isPendingClash(error)) throw error;
    // Already invited: nothing new is created and no second email is sent.
    const existing = await Invitation.findOne({ workspace: workspace._id, email, status: 'pending' });
    return existing ? publicInvitation(existing, 'already_invited') : { email, role, status: 'already_invited' };
  }

  try {
    await sendEmail(invitationEmail({ to: email, inviter, workspace, role, token }));
  } catch {
    // Nobody received the link (sendEmail has logged why), so the invitation must not look
    // pending: it is removed, and the address can be invited again straight away.
    await Invitation.deleteOne({ _id: invitation._id, status: 'pending' }).catch((error) => {
      logger.error('invitations.cleanup_failed', `Could not remove an undelivered invitation (${invitation._id}): ${error.message}`);
    });
    return { email, role, status: 'failed' };
  }
  return publicInvitation(invitation, 'invited');
}

/**
 * Invites each address to the inviter's active workspace and emails it a link. Resolves with
 * `{ sent, invitations }`: one public result per address, in order, with `status` one of
 * "invited", "already_invited", "already_member" or "failed". Never includes a token or hash.
 * Whether an address has a SyncSpace account is never looked up, so it cannot be revealed;
 * only current members of this workspace, whom the inviter can already see, are recognised.
 */
export async function inviteToWorkspace(inviter, invites) {
  const { workspace, role: inviterRole } = await invitingWorkspace(inviter);
  if (invites.some(({ email }) => email === inviter.email)) throw new HttpError(400, "You can't invite yourself.");
  // The whole request is refused before anything is created or sent, as for an invalid entry.
  if (inviterRole !== 'owner' && invites.some(({ role }) => role === 'admin')) throw new HttpError(403, ADMIN_INVITES_BY_OWNER);

  const members = await Membership.find({ workspace: workspace._id }).populate({ path: 'user', select: 'email' });
  const memberRoles = new Map(members.filter((m) => m.user).map((m) => [m.user.email, m.role]));

  // The addresses that will be emailed: not members, and not already invited (those get no new
  // email). readInvites has merged repeats, so each address counts once.
  const notMembers = invites.filter(({ email }) => !memberRoles.has(email)).map(({ email }) => email);
  const pending = notMembers.length
    ? new Set((await Invitation.find({ workspace: workspace._id, email: { $in: notMembers }, status: 'pending', expiresAt: { $gt: new Date() } }, { email: 1 })).map((i) => i.email))
    : new Set();
  const toEmail = notMembers.filter((email) => !pending.has(email)).length;
  const reserved = toEmail ? await takeInvitationEmails(workspace._id, toEmail) : null;

  const invitations = [];
  try {
    for (const { email, role } of invites) {
      invitations.push(memberRoles.has(email)
        ? { email, role: memberRoles.get(email), status: 'already_member' }
        : await inviteOne({ workspace, inviter, email, role }));
    }
  } finally {
    // Units for addresses that were not emailed after all go back.
    const unused = toEmail - invitations.filter((i) => i.status === 'invited').length;
    if (unused > 0) await invitationEmailQuota.give(reserved, unused);
  }

  const count = (status) => invitations.filter((i) => i.status === status).length;
  if (count('already_member') === invitations.length) {
    throw new HttpError(409, invitations.length === 1 ? 'That person is already a member of this workspace.' : 'Everyone on the list is already a member of this workspace.');
  }
  if (count('failed') && !count('invited') && !count('already_invited')) {
    throw new HttpError(503, "We couldn't send the invitations. Try again in a few minutes.");
  }
  return { sent: count('invited'), invitations };
}

// ---------- the invitation link: GET /api/invites/:token and POST /api/invites/:token/decline ----------
// Neither needs a sign-in: the link itself is the proof. The token is never stored, logged or
// sent back; only its SHA-256 hash is looked up. Every way a link can be unusable (malformed,
// unknown, expired, declined, accepted, revoked) gets the same answer, as in the mock
// (client/src/mocks/handlers/auth.js, inviteFor), so a response never tells them apart.

export const INVITATION_GONE = 'This invitation is no longer valid. Ask for a new one.';

// The query for a usable invitation. Expired ones are excluded here, not left to MongoDB's TTL
// job, which removes them up to about a minute late.
const usable = (token) => ({ tokenHash: hashToken(token), status: 'pending', expiresAt: { $gt: new Date() } });

function readToken(token) {
  if (!isTokenShaped(token)) throw new HttpError(404, INVITATION_GONE);
  return token;
}

/**
 * The public details of a usable invitation, in the mock's shape:
 * `{ email, role, expiresAt, workspace: { name, badge }, inviter }`.
 */
export async function invitationDetails(token) {
  const invitation = await Invitation.findOne(usable(readToken(token)));
  if (!invitation) throw new HttpError(404, INVITATION_GONE);
  const [workspace, inviter] = await Promise.all([
    Workspace.findById(invitation.workspace, { name: 1, badge: 1 }),
    User.findById(invitation.inviter, { name: 1, firstName: 1, initials: 1, email: 1, color: 1 }),
  ]);
  // The invite page needs both; an invitation whose workspace or inviter is gone cannot be shown.
  if (!workspace || !inviter) throw new HttpError(404, INVITATION_GONE);
  return {
    email: invitation.email,
    role: invitation.role,
    expiresAt: invitation.expiresAt.toISOString(),
    workspace: { name: workspace.name, badge: workspace.badge },
    inviter: publicUser(inviter),
  };
}

/**
 * Declines a usable invitation. One atomic update moves it from pending to declined, so of
 * several requests at once exactly one succeeds; the others, and any later repeat, get 404.
 * A declined invitation is never usable again. Resolves with null, as the mock does.
 */
export async function declineInvitation(token) {
  const declined = await Invitation.findOneAndUpdate(usable(readToken(token)), { $set: { status: 'declined' } });
  if (!declined) throw new HttpError(404, INVITATION_GONE);
  return null;
}

// ---------- POST /api/invites/:token/accept ----------
// As the mock (client/src/mocks/handlers/auth.js): an unusable link is 404, another account
// 403, and someone who already belongs to a workspace 409. Each person belongs to one workspace.

export const ALREADY_IN_WORKSPACE = 'You already belong to a workspace.';
const wrongAccount = (email) => `This invitation is for ${email}. Log in with that account to accept it.`;

// The three writes, in order. Each one is conditional, so a request that lost a race stops at
// that step instead of overwriting the winner:
// - the claim only matches a still-usable invitation, so one invitation is accepted once;
// - the membership's unique index stops a second membership in the same workspace;
// - the active workspace only moves from the value read before the checks, so of two
//   acceptances (or an acceptance and a new workspace) for one person only one can finish.
// The claim also matches the token's hash: a link replaced by a resend while this request ran
// (resendInvitation) can no longer be accepted.
async function joinWorkspace({ invitation, user, previous, tokenHash, session, done }) {
  const claim = await Invitation.updateOne(
    { _id: invitation._id, tokenHash, status: 'pending', expiresAt: { $gt: new Date() } },
    { $set: { status: 'accepted' } },
    { session },
  );
  if (claim.modifiedCount !== 1) throw new HttpError(404, INVITATION_GONE);
  done.claimed = true;
  const [membership] = await Membership.create([{ user: user._id, workspace: invitation.workspace, role: invitation.role }], { session });
  done.membership = membership._id;
  const moved = await User.updateOne({ _id: user._id, activeWorkspace: previous }, { $set: { activeWorkspace: invitation.workspace } }, { session });
  if (moved.modifiedCount !== 1) throw new HttpError(409, ALREADY_IN_WORKSPACE);
}

// Without a transaction, a failed step removes what the earlier steps wrote, newest first.
// Each removal matches only this request's own writes, so it never touches another request's.
// The invitation goes back to pending only once no membership from it is left, so a failed
// removal never leaves a usable invitation beside the membership it already created.
async function undoJoin({ invitation, user, previous, done }) {
  if (!done.claimed) return;
  const attempt = (step) => step().then(() => true, (error) => {
    logger.error('invitations.undo_failed', `Could not undo a failed invitation acceptance (invitation ${invitation._id}): ${error.message}`);
    return false;
  });
  await attempt(() => User.updateOne({ _id: user._id, activeWorkspace: invitation.workspace }, { $set: { activeWorkspace: previous } }));
  if (done.membership && !await attempt(() => Membership.deleteOne({ _id: done.membership }))) return;
  await attempt(() => Invitation.updateOne({ _id: invitation._id, status: 'accepted' }, { $set: { status: 'pending' } }));
}

/**
 * Accepts a usable invitation for the signed-in person: the invitation becomes accepted, they
 * become a member of its workspace with its role, and it becomes their active workspace, all or
 * nothing. Resolves with null, as the mock does.
 */
export async function acceptInvitation(user, token) {
  const invitation = await Invitation.findOne(usable(readToken(token)));
  // The same rule as reading the link: one whose workspace or inviter is gone is not usable.
  const [workspace, inviter] = invitation
    ? await Promise.all([Workspace.findById(invitation.workspace, { owner: 1 }), User.exists({ _id: invitation.inviter })])
    : [];
  if (!workspace || !inviter) throw new HttpError(404, INVITATION_GONE);
  if (user.email !== invitation.email) throw new HttpError(403, wrongAccount(invitation.email));
  // The owner never changes, and an invitation's inviter and role never change (a resend keeps
  // both), so this holds until the claim below. The invitation itself is left as it is.
  if (invitation.role === 'admin' && String(invitation.inviter) !== String(workspace.owner)) throw new HttpError(403, ADMIN_INVITE_UNAPPROVED);

  // Read before the membership check: a request racing this one has then either already
  // written its membership (seen below) or not yet moved the active workspace from this value.
  const current = await User.findById(user._id, { activeWorkspace: 1 });
  if (!current) throw new HttpError(401, 'Your session has ended. Log in again.');
  if (await Membership.exists({ user: user._id })) throw new HttpError(409, ALREADY_IN_WORKSPACE);

  const job = { invitation, user, previous: current.activeWorkspace ?? null, tokenHash: hashToken(token) };
  try {
    if (await supportsTransactions()) {
      await mongoose.connection.transaction((session) => joinWorkspace({ ...job, session, done: {} }));
    } else {
      const done = {};
      await joinWorkspace({ ...job, done }).catch(async (error) => { await undoJoin({ ...job, done }); throw error; });
    }
  } catch (error) {
    // Already a member of this workspace (a request racing this one got there first).
    if (error?.code === 11000 && error.keyPattern?.user) throw new HttpError(409, ALREADY_IN_WORKSPACE);
    throw error;
  }
  // Committed. The acceptance stands whatever happens to the notification.
  await notifyInviter(invitation, user).catch((error) => {
    logger.error('invitations.notify_failed', `Could not notify the inviter of an accepted invitation (invitation ${invitation._id}): ${error.message}`);
  });
  return null;
}

// The mock's notify(ctx, invite.inviterId, { type: 'role', text: 'accepted your invitation' }):
// never the person accepting, only if the inviter's in-app preference for role notifications is
// on, and only while the inviter is still a member of the invitation's workspace. Runs once per
// invitation: only the one request whose claim succeeded and committed gets here; repeats,
// racing requests and rolled-back transaction attempts never do.
async function notifyInviter(invitation, user) {
  if (String(invitation.inviter) === String(user._id)) return;
  const [inviter, member] = await Promise.all([
    User.findById(invitation.inviter, { notificationPreferences: 1 }),
    Membership.exists({ user: invitation.inviter, workspace: invitation.workspace }),
  ]);
  if (!inviter || !member || inviter.notificationPreferences?.role?.inApp === false) return;
  const note = await Notification.create({ recipient: inviter._id, type: 'role', actor: user._id, text: 'accepted your invitation' });
  publishNotifications([note]); // to the inviter's user room; it never throws
}

// ---------- pending invitations: GET /api/workspace/invitations, resend and revoke ----------
// Decided for this API (the mock had no such routes): the people who may invite (owners and
// admins) may list the active workspace's pending invitations, send one again with a new link, or
// revoke one. Nothing here changes an invitation's address, workspace or role, and the role was
// checked when it was created (never "owner").

export const INVITATION_UNKNOWN = 'This invitation does not exist.';
export const NOT_PENDING = 'This invitation is no longer pending.';
export const INVITATION_CHANGED = 'This invitation was changed at the same moment. Try again.';
export const RESEND_FAILED = "We couldn't send the invitation. Try again in a few minutes.";
export const MANAGERS_ONLY = 'Only owners and admins can manage invitations.';

const isId = (value) => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value);

/** A pending invitation for the Members screen. Never the token or its hash. */
const invitationView = (invitation) => ({
  id: String(invitation._id),
  email: invitation.email,
  role: invitation.role,
  status: invitation.status,
  expiresAt: invitation.expiresAt.toISOString(),
  invitedAt: invitation.createdAt.toISOString(),
  inviterId: String(invitation.inviter),
});

async function invitationManager(user) {
  const access = await workspaceAccess(user);
  if (!INVITERS.includes(access.role)) throw new HttpError(403, MANAGERS_ONLY);
  return access;
}

// An invitation of this workspace that can still be used: unknown ids and other workspaces' are
// 404; accepted, declined, revoked and expired ones are 409. An admin invitation is the owner's
// to re-send or revoke (403 for an admin), as only the owner grants or removes the admin role.
async function usableInvitation({ workspaceId, role }, id) {
  const invitation = isId(id) ? await Invitation.findOne({ _id: id, workspace: workspaceId }).select('+tokenHash') : null;
  if (!invitation) throw new HttpError(404, INVITATION_UNKNOWN);
  if (!invitation.isUsable()) throw new HttpError(409, NOT_PENDING);
  if (invitation.role === 'admin' && role !== 'owner') throw new HttpError(403, ADMIN_INVITATIONS_BY_OWNER);
  return invitation;
}

// A conditional write matched nothing: the invitation stopped being usable, or another request
// changed it first.
async function lostInvitation(id, session = null) {
  const current = await Invitation.findById(id).session(session);
  if (!current) return new HttpError(404, INVITATION_UNKNOWN);
  return new HttpError(409, current.isUsable() ? INVITATION_CHANGED : NOT_PENDING);
}

/**
 * GET /api/workspace/invitations: `{ invitations }`, the active workspace's usable invitations,
 * newest first. Owners and admins only.
 */
export async function listInvitations(user) {
  const { workspaceId } = await invitationManager(user);
  const items = await Invitation.find({ workspace: workspaceId, status: 'pending', expiresAt: { $gt: new Date() } }).sort({ createdAt: -1, _id: -1 });
  return { invitations: items.map(invitationView) };
}

/**
 * POST /api/workspace/invitations/:id/resend: sends the invitation again with a new link.
 * Resolves with `{ status, body }`, body `{ invitation }`.
 * - A new random token replaces the old one (only its SHA-256 hash is stored), so the old link
 *   stops working at once, and the 7 days start again, as the new email says.
 * - The replacement only happens if the invitation still has the token read above: of two
 *   resends at once, one wins and the other is 409, so only one new link is ever emailed.
 * - If the email cannot be sent, the previous token and expiry are put back (unless another
 *   request changed the invitation since), so the link delivered before keeps working, and the
 *   answer is 503. Nothing then points at a link nobody received.
 * - A repeat with the same clientMutationId gets the first answer and sends nothing.
 */
export async function resendInvitation(user, id, { clientMutationId, payload }) {
  const hash = requestHash('POST', `/workspace/invitations/${id}/resend`, payload);
  const repeat = await repeatOf(user, { clientMutationId, hash, self: false });
  if (repeat) return repeat;

  const access = await invitationManager(user);
  const { workspaceId } = access;
  const invitation = await usableInvitation(access, id);
  // A resend keeps the inviter, so a new link for an admin invitation an admin sent (before only
  // the owner could) would still be refused on acceptance: say so instead of emailing it.
  if (invitation.role === 'admin' && !await Workspace.exists({ _id: workspaceId, owner: invitation.inviter })) {
    throw new HttpError(409, ADMIN_INVITE_NOT_RESENDABLE);
  }
  // Sent less than 10 minutes ago: refused before anything is counted (checked again atomically
  // below, for a resend that arrives at the same moment).
  const waitMs = cooldownLeftMs(invitation, new Date());
  if (waitMs > 0) throw resendTooSoon(waitMs);
  const claimed = await claim(user, clientMutationId, hash);
  if (claimed.repeat) return claimed.repeat;
  const { record } = claimed;
  let reserved = null;
  try {
    reserved = await takeInvitationEmails(workspaceId, 1);
    const token = createToken();
    const now = new Date();
    const previous = { tokenHash: invitation.tokenHash, expiresAt: invitation.expiresAt };
    const fresh = { tokenHash: hashToken(token), expiresAt: new Date(now.getTime() + INVITATION_TTL_MS) };
    // One atomic update: still this link, still usable, and last emailed at least 10 minutes ago.
    // Of two resends at once, only one matches; the other sends nothing.
    const updated = await Invitation.findOneAndUpdate(
      { _id: invitation._id, tokenHash: previous.tokenHash, status: 'pending', expiresAt: { $gt: now, $lte: lastSentBefore(now) } },
      { $set: fresh },
      { returnDocument: 'after' },
    );
    if (!updated) {
      // Too soon only if it is still the link read above; one another request replaced is
      // "changed at the same moment", as before.
      const current = await Invitation.findById(invitation._id).select('+tokenHash');
      const left = current?.isUsable() && current.tokenHash === previous.tokenHash ? cooldownLeftMs(current, new Date()) : 0;
      throw left > 0 ? resendTooSoon(left) : await lostInvitation(invitation._id);
    }

    const [workspace, inviter] = await Promise.all([
      Workspace.findById(workspaceId, { name: 1 }),
      User.findById(invitation.inviter, { name: 1 }),
    ]);
    try {
      // From the person who first invited them, as the invitation page shows it.
      await sendEmail(invitationEmail({ to: updated.email, inviter: inviter ?? user, workspace, role: updated.role, token }));
    } catch {
      await Invitation.updateOne({ _id: invitation._id, tokenHash: fresh.tokenHash, status: 'pending' }, { $set: previous }).catch((error) => {
        logger.error('invitations.restore_failed', `Could not restore an invitation after a failed resend (${invitation._id}): ${error.message}`);
      });
      throw new HttpError(503, RESEND_FAILED);
    }
    const body = { invitation: invitationView(updated) };
    reserved = null; // emailed: the unit stays taken
    await completeMutation(record, { status: 200, body });
    return { status: 200, body };
  } catch (error) {
    if (reserved) await invitationEmailQuota.give(reserved);
    await releaseMutation(record);
    throw error;
  }
}

/**
 * DELETE /api/workspace/invitations/:id: revokes a usable invitation, so its link stops working
 * and the address may be invited again. Resolves with `{ status, body }`, body `{ invitation }`
 * with status "revoked". One conditional write moves it from pending to revoked, and accepting
 * moves it from pending to accepted the same way, so of a revoke and an acceptance at once only
 * one can succeed. All or nothing with its repeat record (a transaction where supported). A
 * repeat with the same clientMutationId gets the first answer; a new request for an invitation
 * already revoked is 409.
 */
export async function revokeInvitation(user, id, { clientMutationId, payload }) {
  const hash = requestHash('DELETE', `/workspace/invitations/${id}`, payload);
  const repeat = await repeatOf(user, { clientMutationId, hash, self: false });
  if (repeat) return repeat;

  const invitation = await usableInvitation(await invitationManager(user), id);
  const claimed = await claim(user, clientMutationId, hash);
  if (claimed.repeat) return claimed.repeat;
  const { record } = claimed;
  try {
    return await allOrNothing(async (session, done) => {
      const revoked = await Invitation.findOneAndUpdate(
        { _id: invitation._id, status: 'pending', expiresAt: { $gt: new Date() } },
        { $set: { status: 'revoked' } },
        { returnDocument: 'after', session },
      );
      if (!revoked) throw await lostInvitation(invitation._id, session);
      done.revoked = true;
      const body = { invitation: invitationView(revoked) };
      await completeMutation(record, { status: 200, body }, session);
      return { status: 200, body };
    }, async (done) => {
      if (done.revoked) await Invitation.updateOne({ _id: invitation._id, status: 'revoked' }, { $set: { status: 'pending' } });
    });
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}
