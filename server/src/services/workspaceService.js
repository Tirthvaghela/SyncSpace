import mongoose from 'mongoose';
import { Membership, User, Workspace } from '../models/index.js';
import { HttpError } from '../utils/httpError.js';
import { publicUser } from '../utils/publicUser.js';
import { logger } from '../utils/logger.js';

const ALREADY_MEMBER = 'You already belong to a workspace.';
const SLUG_TAKEN = 'That URL is taken. Try another one.';

// Exactly what the frontend's workspace store reads: no owner, timestamps or internal fields.
export const workspaceView = ({ _id, name, slug, badge }) => ({ id: String(_id), name, slug, badge });

// What a person without a usable workspace gets; the frontend then opens onboarding.
export const NO_WORKSPACE = Object.freeze({ workspace: null, role: null, members: [] });

/**
 * The signed-in person's active workspace, their role in it, and its members.
 * Falls back to NO_WORKSPACE when there is no active workspace, when it no longer exists,
 * or when the person is no longer a member of it. Nothing is written: a stale reference is
 * left for whatever sets the active workspace next.
 */
export async function currentWorkspace(user) {
  if (!user.activeWorkspace) return NO_WORKSPACE;
  const [workspace, membership] = await Promise.all([
    Workspace.findById(user.activeWorkspace),
    Membership.findOne({ user: user._id, workspace: user.activeWorkspace }),
  ]);
  if (!workspace || !membership) return NO_WORKSPACE;

  // Only the public profile fields are loaded; hashes and preferences never leave the database.
  const memberships = await Membership.find({ workspace: workspace._id })
    .sort({ createdAt: 1, _id: 1 })
    .populate({ path: 'user', select: 'name firstName initials email color' });
  return {
    workspace: workspaceView(workspace),
    role: membership.role,
    // A membership whose user was deleted is skipped rather than sent half-empty.
    members: memberships.filter((m) => m.user).map((m) => ({ ...publicUser(m.user), role: m.role })),
  };
}

// Up to two characters for the workspace icon: the first letter or digit of the first words,
// as the mock does ("Team 3 · Weintern" → "T3"). Falls back to the URL, which always starts
// with one.
export function badgeFor(name, slug) {
  let badge = '';
  for (const word of name.split(' ')) {
    const first = word.match(/[\p{L}\p{N}]/u)?.[0].toUpperCase();
    if (first && badge.length + first.length <= 2) badge += first;
    if (badge.length === 2) break;
  }
  return badge || slug[0].toUpperCase();
}

// Transactions need a replica set or sharded cluster (Atlas is one). A standalone server,
// such as a default local install or the in-memory test server, has none. Checked once per
// connection.
const transactionSupport = new WeakMap();
export async function supportsTransactions(connection = mongoose.connection) {
  const client = connection.getClient();
  if (!transactionSupport.has(client)) {
    const hello = await connection.db.admin().command({ hello: 1 });
    transactionSupport.set(client, Boolean(hello.setName || hello.msg === 'isdbgrid'));
  }
  return transactionSupport.get(client);
}

// The three writes. The last one only succeeds while the person's active workspace is still
// what it was when the request started, so of two overlapping requests only one can win.
async function insertWorkspace({ fields, user, previous, session, created }) {
  const [workspace] = await Workspace.create([fields], { session });
  created.workspace = workspace._id;
  await Membership.create([{ user: user._id, workspace: workspace._id, role: 'owner' }], { session });
  created.membership = true;
  const claim = await User.updateOne(
    { _id: user._id, activeWorkspace: previous },
    { $set: { activeWorkspace: workspace._id } },
    { session },
  );
  if (claim.modifiedCount !== 1) throw new HttpError(409, ALREADY_MEMBER);
  return workspace;
}

// Without a transaction, a failed step removes what the earlier steps wrote. Each removal
// matches only this request's own documents, so it can never touch someone else's data.
async function undo({ user, previous, created }) {
  if (!created.workspace) return;
  try {
    await User.updateOne({ _id: user._id, activeWorkspace: created.workspace }, { $set: { activeWorkspace: previous } });
    if (created.membership) await Membership.deleteOne({ user: user._id, workspace: created.workspace });
    await Workspace.deleteOne({ _id: created.workspace, owner: user._id });
  } catch (error) {
    logger.error('workspaces.undo_failed', `Could not undo a failed workspace creation (workspace ${created.workspace}): ${error.message}`);
  }
}

// A request that repeats one which already finished (for example after a lost response):
// the person owns their active workspace and it has exactly this name and URL.
const isRepeat = (current, { name, slug }) => current.role === 'owner' && current.workspace?.slug === slug && current.workspace?.name === name;

/**
 * Creates a workspace owned by `user`, their owner membership, and makes it their active
 * workspace, all or nothing. Someone who already belongs to a workspace is refused (409)
 * rather than having their active workspace replaced, unless the request repeats the one
 * that created it, which gets the same workspace back and changes nothing.
 * Resolves with `{ workspace, created }`; `workspace` is the public view.
 */
export async function createWorkspace(user, input) {
  const current = await currentWorkspace(user);
  if (isRepeat(current, input)) return { workspace: current.workspace, created: false };
  if (current.workspace || await Membership.exists({ user: user._id })) throw new HttpError(409, ALREADY_MEMBER);

  // A reference that leads nowhere usable (see currentWorkspace) may be replaced.
  const job = { fields: { ...input, badge: badgeFor(input.name, input.slug), owner: user._id }, user, previous: user.activeWorkspace ?? null, created: {} };
  try {
    const workspace = await supportsTransactions()
      ? await mongoose.connection.transaction((session) => insertWorkspace({ ...job, session, created: {} }))
      : await insertWorkspace(job).catch(async (error) => { await undo(job); throw error; });
    return { workspace: workspaceView(workspace), created: true };
  } catch (error) {
    if (error?.code !== 11000 || !error.keyPattern?.slug) throw error;
    // Two copies of the same request at once: the other one may already have finished.
    const fresh = await User.findById(user._id);
    const again = fresh && await currentWorkspace(fresh);
    if (again && isRepeat(again, input)) return { workspace: again.workspace, created: false };
    throw new HttpError(409, SLUG_TAKEN);
  }
}
