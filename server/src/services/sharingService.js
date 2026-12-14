import { Board, Membership, Notification, User } from '../models/index.js';
import { applyBoardAccess, publishToUser } from '../realtime/membership.js';
import { publishNotifications } from '../realtime/publish.js';
import { HttpError } from '../utils/httpError.js';
import { publicUser } from '../utils/publicUser.js';
import { boardAccess, boardView } from './boardService.js';
import { allOrNothing, claimOrRepeat } from './cardService.js';
import { MEMBER_GONE } from './memberService.js';
import { completeMutation, earlierMutation, releaseMutation, requestHash } from './mutationRecords.js';

// Sharing a board with Viewers (GET, PUT and DELETE /api/boards/:id/viewers[/:userId]). A Viewer
// opens only the boards that list them in Board.viewers; owners, admins and members open every
// board, so only Viewers are shared with. There is no frontend contract yet (the mock has one
// `sharedWithGuests` flag per board); this one was decided for the server:
// - Owners and admins manage sharing, as they manage members ('workspace:roles').
// - Sharing a board already shared, or revoking one not shared, changes and sends nothing.
// - The board's version is not raised: its content does not change.

export const NOT_A_VIEWER = 'Only viewers can be given access to a board. Owners, admins and members already see every board.';
export const VIEWER_CHANGED = "This person's role changed at the same moment. Try again.";
const NO_PERMISSION = "You don't have permission to do that.";
const MANAGERS = ['owner', 'admin'];
const STILL_SAVING = 'This change is still being saved. Try again in a moment.';

const isId = (value) => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value);
const includes = (ids, id) => ids.some((v) => String(v) === String(id));

// The board, in the person's active workspace, if they may manage its sharing: the board's 404
// for one that is not there, 403 for anyone but owners and admins.
async function managedBoard(user, boardId) {
  const access = await boardAccess(user, boardId);
  if (!MANAGERS.includes(access.role)) throw new HttpError(403, NO_PERMISSION);
  return access;
}

/** The Viewers a board is shared with who are still Viewers of its workspace, as GET /api/workspace lists members. */
async function viewersOf(board, session = null) {
  const memberships = await Membership.find({ workspace: board.workspace, user: { $in: board.viewers }, role: 'viewer' }, { user: 1, role: 1 }).session(session);
  const roles = new Map(memberships.map((m) => [String(m.user), m.role]));
  const users = await User.find({ _id: { $in: [...roles.keys()] } }, { name: 1, firstName: 1, initials: 1, email: 1, color: 1 }).session(session);
  const byId = new Map(users.map((u) => [String(u._id), u]));
  return board.viewers.map(String).filter((id) => byId.has(id)).map((id) => ({ ...publicUser(byId.get(id)), role: roles.get(id) }));
}

/** GET /api/boards/:id/viewers: `{ viewers }`, in the order they were given access. */
export async function listBoardViewers(user, boardId) {
  const { board } = await managedBoard(user, boardId);
  return { viewers: await viewersOf(board) };
}

// The person making the change, checked again inside the write (their role may have changed).
async function recheckManager(user, workspaceId, session) {
  const actor = await Membership.findOne({ workspace: workspaceId, user: user._id }, { role: 1 }).session(session);
  if (!actor) throw new HttpError(403, 'Join a workspace first.');
  if (!MANAGERS.includes(actor.role)) throw new HttpError(403, NO_PERMISSION);
}

// A `role` notification, if the person's in-app preference allows it.
async function notify({ user, targetId, board, text, session, done }) {
  const person = await User.findById(targetId, { notificationPreferences: 1 }).session(session);
  if (!person || person.notificationPreferences?.role?.inApp === false) return [];
  const notes = await Notification.create([{ recipient: targetId, type: 'role', actor: user._id, board, text }], { session });
  done.notes = notes.map((n) => n._id);
  return notes; // sent as notification:new once the change has committed
}

// A request seen before gets its first answer, if the person may still manage the board.
async function repeatOf(user, boardId, { clientMutationId, hash }) {
  const earlier = await earlierMutation({ user, clientMutationId, hash, busy: STILL_SAVING });
  if (!earlier) return null;
  await managedBoard(user, boardId);
  return { status: earlier.status, body: earlier.body };
}

/**
 * PUT /api/boards/:id/viewers/:userId: shares the board with a Viewer of its workspace. Resolves
 * with `{ status, body }`, body `{ viewers }`. The Viewer is told ("shared <board> with you", about
 * the board) and their tabs get `board:shared`; nothing is sent if it was shared already.
 */
export async function shareBoard(user, boardId, targetId, { clientMutationId, payload }) {
  const hash = requestHash('PUT', `/boards/${boardId}/viewers/${targetId}`, payload);
  const repeat = await repeatOf(user, boardId, { clientMutationId, hash });
  if (repeat) return repeat;

  const { board, workspaceId } = await managedBoard(user, boardId);
  const target = isId(targetId) ? await Membership.findOne({ workspace: workspaceId, user: targetId }) : null;
  if (!target) throw new HttpError(404, MEMBER_GONE);
  if (target.role !== 'viewer') throw new HttpError(400, NOT_A_VIEWER);

  const { record, repeat: running } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (running) return running;
  try {
    const { result, notes, shared } = await allOrNothing(async (session, done) => {
      // A write to the Viewer's membership, only while they are still a Viewer: in a transaction it
      // conflicts with a role change or removal at the same moment, so one waits for the other.
      const still = await Membership.findOneAndUpdate({ _id: target._id, role: 'viewer' }, { $set: { role: 'viewer' } }, { session });
      if (!still) throw new HttpError(409, VIEWER_CHANGED);
      await recheckManager(user, workspaceId, session);
      const before = await Board.findOneAndUpdate({ _id: board._id, workspace: workspaceId }, { $addToSet: { viewers: target.user } }, { returnDocument: 'before', session });
      if (!before) throw new HttpError(404, 'This board does not exist or was removed.');
      const added = !includes(before.viewers, target.user);
      if (added) done.added = true;
      // Without transactions: the Viewer is checked again after the board was written, while a
      // removal deletes the membership before it reads the boards, so one of the two sees the other.
      if (added && !await Membership.exists({ _id: target._id, role: 'viewer' }).session(session)) throw new HttpError(409, VIEWER_CHANGED);
      const after = await Board.findById(board._id).session(session);
      const notes = added ? await notify({ user, targetId: target.user, board: board._id, text: `shared ${after.name} with you`, session, done }) : [];
      const body = { viewers: await viewersOf(after, session) };
      await completeMutation(record, { status: 200, body }, session);
      return { result: { status: 200, body }, notes, shared: added ? after : null };
    }, async (done) => {
      if (done.added) await Board.updateOne({ _id: board._id }, { $pull: { viewers: target.user } });
    });
    if (shared) {
      // Committed, and the first time only. Told first, then their tabs learn of the board.
      await publishNotifications(notes);
      publishToUser(target.user, 'board:shared', {
        boardId: String(board._id), actorId: String(user._id), clientMutationId, board: boardView(shared, { role: 'viewer', userId: target.user }),
      });
      await applyBoardAccess(workspaceId, target.user);
    }
    return result;
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}

/**
 * DELETE /api/boards/:id/viewers/:userId: the board is no longer shared with that person. Resolves
 * with `{ status, body }`, body `{ viewers }`. They are told ("removed your access to <board>",
 * about no board, so they can still read it), their tabs get `board:unshared`, leave the board's
 * room and stop showing it; the board and its data stay. Nothing is sent if it was not shared.
 */
export async function unshareBoard(user, boardId, targetId, { clientMutationId, payload }) {
  const hash = requestHash('DELETE', `/boards/${boardId}/viewers/${targetId}`, payload);
  const repeat = await repeatOf(user, boardId, { clientMutationId, hash });
  if (repeat) return repeat;

  const { board, workspaceId } = await managedBoard(user, boardId);
  const target = isId(targetId) ? await Membership.findOne({ workspace: workspaceId, user: targetId }) : null;
  // Someone no longer in the workspace can still be taken off the board, if they are on it.
  if (!target && !(isId(targetId) && includes(board.viewers, targetId))) throw new HttpError(404, MEMBER_GONE);
  const targetUser = target?.user ?? board.viewers.find((v) => String(v) === targetId);

  const { record, repeat: running } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (running) return running;
  try {
    const { result, notes, removed } = await allOrNothing(async (session, done) => {
      await recheckManager(user, workspaceId, session);
      const before = await Board.findOneAndUpdate({ _id: board._id, workspace: workspaceId }, { $pull: { viewers: targetUser } }, { returnDocument: 'before', session });
      if (!before) throw new HttpError(404, 'This board does not exist or was removed.');
      const wasShared = includes(before.viewers, targetUser);
      if (wasShared) done.removed = true;
      const after = await Board.findById(board._id).session(session);
      const stillMember = target && await Membership.exists({ _id: target._id }).session(session);
      const notes = wasShared && stillMember
        ? await notify({ user, targetId: targetUser, board: null, text: `removed your access to ${after.name}`, session, done })
        : [];
      const body = { viewers: await viewersOf(after, session) };
      await completeMutation(record, { status: 200, body }, session);
      return { result: { status: 200, body }, notes, removed: wasShared };
    }, async (done) => {
      if (done.removed) await Board.updateOne({ _id: board._id }, { $addToSet: { viewers: targetUser } });
    });
    if (removed) {
      await publishNotifications(notes);
      publishToUser(targetUser, 'board:unshared', { boardId: String(board._id), actorId: String(user._id), clientMutationId });
      await applyBoardAccess(workspaceId, targetUser);
    }
    return result;
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}
