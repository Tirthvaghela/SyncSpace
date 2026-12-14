import { Board, Membership, Notification, User, Workspace } from '../models/index.js';
import { applyMemberAccess, publishMembership } from '../realtime/membership.js';
import { publishNotifications } from '../realtime/publish.js';
import { HttpError } from '../utils/httpError.js';
import { publicUser } from '../utils/publicUser.js';
import { workspaceAccess } from './boardService.js';
import { allOrNothing, putBack } from './cardService.js';
import { claimMutation, completeMutation, earlierMutation, finishedMutation, releaseMutation, requestHash } from './mutationRecords.js';
import { memberRemoved, memberRoleChanged } from './securityLog.js';

// Changing a member's role and removing a member (PATCH and DELETE /api/workspace/members/:userId),
// in the person's active workspace. Decided for this API (there is no frontend contract yet):
// - Owners and admins manage members ('workspace:roles', client/src/lib/permissions.js). An admin
//   manages only members and viewers, and may not make anyone an admin; only the owner grants or
//   removes the admin role, or removes an admin.
// - The owner is never changed or removed here, and cannot leave. Ownership changes hands only
//   when the owner transfers it to an admin (Phase 4, approved: src/services/workspaceSettingsService.js).
// - Nobody changes their own role. Anyone but the owner may remove themselves (leave).
// - A removed member keeps their account, comments, activity and card assignments; they lose the
//   boards shared with them (Board.viewers) and, at once, every board room and presence tab.

export const MEMBER_GONE = 'This person is not a member of this workspace.';
export const OWNER_FIXED = "The workspace owner can't be changed or removed.";
export const OWNER_STAYS = "The workspace owner can't leave the workspace.";
export const OWN_ROLE = "You can't change your own role.";
export const ADMINS_BY_OWNER = 'Only the owner can make someone an admin, or change or remove an admin.';
export const CHANGED_MEANWHILE = 'This member was changed at the same moment. Try again.';
const NO_PERMISSION = "You don't have permission to do that.";
const STILL_SAVING = 'This change is still being saved. Try again in a moment.';
const MANAGERS = ['owner', 'admin'];
const ROLE_NAMES = { admin: 'Admin', member: 'Member', viewer: 'Viewer' };

const isId = (value) => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value);

/** A member in the shape of GET /api/workspace's `members`: the public profile plus `role`. */
export async function memberView(membership) {
  const user = await User.findById(membership.user, { name: 1, firstName: 1, initials: 1, email: 1, color: 1 });
  return { ...publicUser(user), role: membership.role };
}

// The person's own workspace and role, which must allow managing members.
async function managerAccess(user) {
  const access = await workspaceAccess(user);
  if (!MANAGERS.includes(access.role)) throw new HttpError(403, NO_PERMISSION);
  return access;
}

// The rules on whom `actorRole` may change or remove. `to` is the new role, when changing one.
function checkAuthority(actorRole, target, to) {
  if (target.role === 'owner') throw new HttpError(403, OWNER_FIXED);
  if (actorRole === 'owner') return;
  if (actorRole !== 'admin') throw new HttpError(403, NO_PERMISSION);
  if (target.role === 'admin' || to === 'admin') throw new HttpError(403, ADMINS_BY_OWNER);
}

// A request seen before (the same clientMutationId and body) gets its first answer without doing
// anything again, as the mock does, provided the person may still do it: a manager must still be
// one; someone who left needs no workspace any more. Resolves with the answer, or null.
// Pending invitations use it too (invitationService.js): managing them needs the same roles.
export async function repeatOf(user, { clientMutationId, hash, self }) {
  const earlier = await earlierMutation({ user, clientMutationId, hash, busy: STILL_SAVING });
  if (!earlier) return null;
  if (!self) await managerAccess(user);
  return { status: earlier.status, body: earlier.body };
}

// Claims the clientMutationId, or waits for and returns the answer of a request that has it.
export async function claim(user, clientMutationId, hash) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { record, existing } = await claimMutation({ user, clientMutationId, hash, busy: STILL_SAVING });
    if (record) return { record };
    const finished = await finishedMutation(existing, STILL_SAVING);
    if (finished) return { repeat: { status: finished.status, body: finished.body } };
  }
  throw new HttpError(409, STILL_SAVING);
}

// The person making the change, checked again inside the write: if their own role changed since
// the request began (an owner demoted the admin meanwhile), the write is refused and undone.
async function recheckActor(user, workspaceId, target, to, session) {
  const actor = await Membership.findOne({ workspace: workspaceId, user: user._id }, { role: 1 }).session(session);
  if (!actor) throw new HttpError(403, 'Join a workspace first.');
  checkAuthority(actor.role, target, to);
}

// The membership's write found nothing to change: gone, or changed by another request.
async function lost(target, session) {
  const still = await Membership.exists({ _id: target._id }).session(session);
  return new HttpError(still ? 409 : 404, still ? CHANGED_MEANWHILE : MEMBER_GONE);
}

// A `role` notification to the member, about no board, if their in-app preference allows it.
export async function notifyMember({ user, targetId, text, session, done }) {
  const person = await User.findById(targetId, { notificationPreferences: 1 }).session(session);
  if (!person || person.notificationPreferences?.role?.inApp === false) return [];
  const notes = await Notification.create([{ recipient: targetId, type: 'role', actor: user._id, text }], { session });
  done.notes = notes.map((n) => n._id);
  return notes; // sent as notification:new once the change has committed
}

/**
 * PATCH /api/workspace/members/:userId with `{ role }`: gives a member of the person's active
 * workspace another role (admin, member or viewer). Resolves with `{ status, body }`, body
 * `{ member }` in the shape of GET /api/workspace's members. The same role again is a success that
 * changes nothing and tells nobody.
 */
export async function changeMemberRole(user, targetId, { clientMutationId, payload, role }, context = {}) {
  const hash = requestHash('PATCH', `/workspace/members/${targetId}`, payload);
  const repeat = await repeatOf(user, { clientMutationId, hash, self: false });
  if (repeat) return repeat;

  const { workspaceId, role: actorRole } = await managerAccess(user);
  const target = isId(targetId) ? await Membership.findOne({ workspace: workspaceId, user: targetId }) : null;
  if (!target) throw new HttpError(404, MEMBER_GONE);
  if (String(target.user) === String(user._id)) throw new HttpError(403, OWN_ROLE);
  checkAuthority(actorRole, target, role);

  const claimed = await claim(user, clientMutationId, hash);
  if (claimed.repeat) return claimed.repeat;
  const { record } = claimed;
  try {
    if (target.role === role) {
      const body = { member: await memberView(target) };
      await completeMutation(record, { status: 200, body });
      return { status: 200, body };
    }
    const { result, notes, member } = await allOrNothing(async (session, done) => {
      // Only if the role is still the one checked above: of two changes at once, one wins.
      const updated = await Membership.findOneAndUpdate({ _id: target._id, role: target.role }, { $set: { role } }, { returnDocument: 'after', session });
      if (!updated) throw await lost(target, session);
      done.role = { from: target.role, to: role };
      await recheckActor(user, workspaceId, target, role, session);
      const notes = await notifyMember({ user, targetId: target.user, text: `changed your role to ${ROLE_NAMES[role]}`, session, done });
      const body = { member: await memberView(updated) };
      await completeMutation(record, { status: 200, body }, session);
      return { result: { status: 200, body }, notes, member: body.member };
    }, async (done) => {
      // Back to the old role, unless another request has changed it since.
      if (done.role) await Membership.updateOne({ _id: target._id, role: done.role.to }, { $set: { role: done.role.from } });
    });
    // Committed, and the first time only. The person is told first, then the workspace: waited
    // for, so the order holds (publishNotifications never throws).
    memberRoleChanged({ workspaceId, actorId: user._id, targetId: target.user, from: target.role, to: role, context });
    await publishNotifications(notes);
    await publishMembership(workspaceId, 'workspace:member-updated', { workspaceId: String(workspaceId), actorId: String(user._id), clientMutationId, member });
    await applyMemberAccess(workspaceId, target.user);
    return result;
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}

/**
 * DELETE /api/workspace/members/:userId: removes a member from the person's active workspace, or,
 * with their own id, lets them leave it. Resolves with `{ status, body }`; the controller answers
 * null. The account is kept; the membership and the boards shared with them go, and their open
 * connections lose the workspace's boards and presence at once.
 */
export async function removeMember(user, targetId, { clientMutationId, payload }, context = {}) {
  const hash = requestHash('DELETE', `/workspace/members/${targetId}`, payload);
  const self = targetId === String(user._id);
  const repeat = await repeatOf(user, { clientMutationId, hash, self });
  if (repeat) return repeat;

  const { workspaceId, role: actorRole } = self ? await workspaceAccess(user) : await managerAccess(user);
  const target = isId(targetId) ? await Membership.findOne({ workspace: workspaceId, user: targetId }) : null;
  if (!target) throw new HttpError(404, MEMBER_GONE);
  if (target.role === 'owner') throw new HttpError(403, self ? OWNER_STAYS : OWNER_FIXED);
  if (!self) checkAuthority(actorRole, target);

  const claimed = await claim(user, clientMutationId, hash);
  if (claimed.repeat) return claimed.repeat;
  const { record } = claimed;
  try {
    const workspace = await Workspace.findById(workspaceId, { name: 1 });
    const { result, notes } = await allOrNothing(async (session, done) => {
      const removed = await Membership.findOneAndDelete({ _id: target._id, role: target.role }, { session, lean: true });
      if (!removed) throw await lost(target, session);
      done.membership = removed;
      if (!self) await recheckActor(user, workspaceId, target, undefined, session);
      // The boards shared with them as a Viewer are shared no more.
      const shared = (await Board.find({ workspace: workspaceId, viewers: target.user }, { _id: 1 }).session(session)).map((b) => b._id);
      if (shared.length) {
        await Board.updateMany({ _id: { $in: shared } }, { $pull: { viewers: target.user } }, { session });
        done.shared = shared;
      }
      // Never to yourself: someone leaving is not told they left.
      const notes = self ? [] : await notifyMember({ user, targetId: target.user, text: `removed you from ${workspace.name}`, session, done });
      const body = { removed: String(target.user) }; // stored for repeats; the answer itself is null
      await completeMutation(record, { status: 200, body }, session);
      return { result: { status: 200, body }, notes };
    }, async (done) => {
      if (done.shared) await Board.updateMany({ _id: { $in: done.shared } }, { $addToSet: { viewers: target.user } });
      if (done.membership) await putBack(Membership.collection, [done.membership]);
    });
    memberRemoved({ workspaceId, actorId: user._id, targetId: target.user, role: target.role, left: self, context });
    await publishNotifications(notes); // first, as above
    await applyMemberAccess(workspaceId, target.user, { removed: true });
    await publishMembership(workspaceId, 'workspace:member-removed', { workspaceId: String(workspaceId), actorId: String(user._id), clientMutationId, userId: String(target.user) }, { alsoTo: [target.user] });
    return result;
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}
