import { Membership, Workspace } from '../models/index.js';
import { publishMembership } from '../realtime/membership.js';
import { publishNotifications } from '../realtime/publish.js';
import { HttpError } from '../utils/httpError.js';
import { workspaceAccess } from './boardService.js';
import { allOrNothing } from './cardService.js';
import { claim, MEMBER_GONE, memberView, notifyMember, repeatOf } from './memberService.js';
import { completeMutation, releaseMutation, requestHash } from './mutationRecords.js';
import { ownershipTransferred } from './securityLog.js';
import { badgeFor, workspaceView } from './workspaceService.js';

// Workspace settings (Phase 4, approved by Tirth, Mimansa and Priyanka):
// - Owners and admins rename the person's active workspace. The badge is always derived from the
//   name and the URL never changes. A rename made by someone else meanwhile is refused (409), not
//   silently replaced.
// - Only the owner transfers ownership, and only to an admin of the same workspace; the previous
//   owner becomes an admin. Workspace.owner and both memberships change together: in a transaction
//   where the database supports one (Atlas), otherwise with each write conditional on the state just
//   checked and undone if a later one fails. Of two transfers, or a transfer and a role change, at
//   the same moment, one wins and the other is refused, so there is never a second owner or none.
// Like every other publish, the real-time events go out only after the change has committed.

const NO_PERMISSION = "You don't have permission to do that.";
const OWNER_ONLY = 'Only the workspace owner can transfer ownership.';
const ADMINS_ONLY = 'Ownership can only go to an admin. Make them an admin first.';
const NOT_YOURSELF = 'You already own this workspace.';
const CHANGED_MEANWHILE = 'The workspace or its members changed at the same moment. Try again.';
const MANAGERS = ['owner', 'admin'];

const renamedMeanwhile = (name) => new HttpError(409, `Someone renamed the workspace to "${name}" meanwhile. Check the name and try again.`);

/**
 * PATCH /api/workspace: renames the person's active workspace. Resolves with the public workspace
 * view `{ id, name, slug, badge }`. The same name again changes nothing and tells nobody.
 */
export async function renameWorkspace(user, { name, currentName }) {
  const { workspaceId, role } = await workspaceAccess(user);
  if (!MANAGERS.includes(role)) throw new HttpError(403, NO_PERMISSION);
  const workspace = await Workspace.findById(workspaceId);
  if (!workspace) throw new HttpError(403, 'Join a workspace first.');
  if (workspace.name === name) return workspaceView(workspace); // a repeat, or nothing to change
  if (workspace.name !== currentName) throw renamedMeanwhile(workspace.name);

  const before = { name: workspace.name, badge: workspace.badge };
  const updated = await allOrNothing(async (session, done) => {
    // Only if the name is still the one the person was editing: of two renames, one wins.
    const renamed = await Workspace.findOneAndUpdate(
      { _id: workspaceId, name: currentName },
      { $set: { name, badge: badgeFor(name, workspace.slug) } },
      { returnDocument: 'after', session, runValidators: true },
    );
    if (!renamed) throw renamedMeanwhile((await Workspace.findById(workspaceId, { name: 1 }).session(session))?.name ?? currentName);
    done.renamed = name;
    // The person's role checked again at the point of writing (demoted or removed meanwhile).
    const actor = await Membership.findOne({ workspace: workspaceId, user: user._id }, { role: 1 }).session(session);
    if (!actor || !MANAGERS.includes(actor.role)) throw new HttpError(403, NO_PERMISSION);
    return renamed;
  }, async (done) => {
    if (done.renamed) await Workspace.updateOne({ _id: workspaceId, name: done.renamed }, { $set: before });
  });
  const view = workspaceView(updated);
  await publishMembership(workspaceId, 'workspace:updated', { workspaceId: String(workspaceId), actorId: String(user._id), workspace: view });
  return view;
}

/**
 * POST /api/workspace/owner: the owner makes an admin of their workspace the owner, and becomes an
 * admin. Resolves with `{ status, body }`, body `{ owner, previousOwner }`, both members in the shape
 * of GET /api/workspace's `members`. A repeat (same clientMutationId and body) gets the first answer.
 */
export async function transferOwnership(user, { userId, clientMutationId, payload }, context = {}) {
  const hash = requestHash('POST', '/workspace/owner', payload);
  const repeat = await repeatOf(user, { clientMutationId, hash, self: false });
  if (repeat) return repeat;

  const { workspaceId, role } = await workspaceAccess(user);
  if (role !== 'owner') throw new HttpError(403, OWNER_ONLY);
  if (userId === String(user._id)) throw new HttpError(400, NOT_YOURSELF);
  const target = await Membership.findOne({ workspace: workspaceId, user: userId });
  if (!target) throw new HttpError(404, MEMBER_GONE);
  if (target.role !== 'admin') throw new HttpError(409, ADMINS_ONLY);

  const claimed = await claim(user, clientMutationId, hash);
  if (claimed.repeat) return claimed.repeat;
  const { record } = claimed;
  try {
    const workspace = await Workspace.findById(workspaceId, { name: 1 });
    const { result, notes, members } = await allOrNothing(async (session, done) => {
      // 1. The workspace's owner, only if it is still the person asking.
      const moved = await Workspace.findOneAndUpdate({ _id: workspaceId, owner: user._id }, { $set: { owner: target.user } }, { session });
      if (!moved) throw new HttpError(409, CHANGED_MEANWHILE);
      done.workspace = true;
      // 2. The person asking, from owner to admin, only if still the owner.
      const previous = await Membership.findOneAndUpdate({ workspace: workspaceId, user: user._id, role: 'owner' }, { $set: { role: 'admin' } }, { returnDocument: 'after', session });
      if (!previous) throw new HttpError(409, CHANGED_MEANWHILE);
      done.previous = previous._id;
      // 3. The new owner, from admin to owner, only if still an admin (not demoted or removed).
      const next = await Membership.findOneAndUpdate({ _id: target._id, role: 'admin' }, { $set: { role: 'owner' } }, { returnDocument: 'after', session });
      if (!next) {
        const still = await Membership.exists({ _id: target._id }).session(session);
        throw new HttpError(still ? 409 : 404, still ? ADMINS_ONLY : MEMBER_GONE);
      }
      done.next = next._id;
      // Exactly one owner, and it is the one the workspace names.
      const owners = await Membership.find({ workspace: workspaceId, role: 'owner' }, { user: 1 }).session(session);
      if (owners.length !== 1 || String(owners[0].user) !== String(target.user)) throw new HttpError(409, CHANGED_MEANWHILE);

      const notes = await notifyMember({ user, targetId: target.user, text: `made you the owner of ${workspace.name}`, session, done });
      const body = { owner: await memberView(next), previousOwner: await memberView(previous) };
      await completeMutation(record, { status: 200, body }, session);
      return { result: { status: 200, body }, notes, members: [body.owner, body.previousOwner] };
    }, async (done) => {
      // Each step back, only where it still holds what this request wrote.
      if (done.next) await Membership.updateOne({ _id: done.next, role: 'owner' }, { $set: { role: 'admin' } });
      if (done.previous) await Membership.updateOne({ _id: done.previous, role: 'admin' }, { $set: { role: 'owner' } });
      if (done.workspace) await Workspace.updateOne({ _id: workspaceId, owner: target.user }, { $set: { owner: user._id } });
    });
    ownershipTransferred({ workspaceId, actorId: user._id, targetId: target.user, context });
    await publishNotifications(notes);
    for (const member of members) {
      await publishMembership(workspaceId, 'workspace:member-updated', { workspaceId: String(workspaceId), actorId: String(user._id), clientMutationId, member });
    }
    return result;
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}
