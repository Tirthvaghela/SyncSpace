import { MAX_SAVED_VIEWS_PER_PERSON, MAX_SHARED_VIEWS_PER_BOARD } from '../models/constants.js';
import { BoardView } from '../models/index.js';
import { HttpError } from '../utils/httpError.js';
import { boardAccess, EDITORS } from './boardService.js';

// Saved board views: a name, a view and filters, kept per board. Anyone who may open the board
// may save views for themselves; sharing one with the team needs a role that may edit (owners,
// admins and members). A view is changed by the person who saved it; owners and admins may also
// stop sharing or delete a shared view (tidying the team's list). Not part of the board's
// versioned state: no board version, no event; the list is read when it is opened.

export const VIEW_GONE = 'This saved view was removed.';
export const NOT_YOUR_VIEW = 'You can only change your own saved views.';
export const VIEW_ID_TAKEN = 'A saved view with this id already exists.';
export const TOO_MANY_VIEWS = `You can keep up to ${MAX_SAVED_VIEWS_PER_PERSON} saved views on a board.`;
export const TOO_MANY_SHARED = `This board already has ${MAX_SHARED_VIEWS_PER_BOARD} shared views.`;
const NO_PERMISSION = "You don't have permission to do that.";
const ADMINS = ['owner', 'admin'];

/** `{ id, boardId, name, shared, view, filters, ownerId, createdAt }`. */
export const boardViewView = (view) => ({
  id: view.clientId,
  boardId: String(view.board),
  name: view.name,
  shared: view.shared,
  view: view.view,
  filters: { users: view.filters.users.map(String), priorities: [...view.filters.priorities], dueThisWeek: view.filters.dueThisWeek },
  ownerId: String(view.owner),
  createdAt: view.createdAt.toISOString(),
});

const mayShare = (role) => EDITORS.includes(role);
const isClash = (error) => error?.code === 11000 && Boolean(error.keyPattern?.clientId);

async function checkLimits({ board, user, shared, except = null }) {
  const others = except ? { _id: { $ne: except } } : {};
  if (shared && await BoardView.countDocuments({ board: board._id, shared: true, ...others }) >= MAX_SHARED_VIEWS_PER_BOARD) throw new HttpError(409, TOO_MANY_SHARED);
  if (await BoardView.countDocuments({ board: board._id, owner: user._id, ...others }) >= MAX_SAVED_VIEWS_PER_PERSON) throw new HttpError(409, TOO_MANY_VIEWS);
}

/** GET /api/boards/:id/views: the shared views, then the person's own, each oldest first. */
export async function listBoardViews(user, boardId) {
  const { board } = await boardAccess(user, boardId);
  const views = await BoardView.find({ board: board._id, $or: [{ shared: true }, { owner: user._id }] }).sort({ createdAt: 1, _id: 1 });
  return [...views.filter((v) => v.shared), ...views.filter((v) => !v.shared)].map(boardViewView);
}

/**
 * POST /api/boards/:id/views. A repeat of the same request (the same id, by the same person, on
 * the same board) gets the view made the first time; the id used for anything else is a 409.
 */
export async function createBoardView(user, boardId, input) {
  const { board, role } = await boardAccess(user, boardId);
  if (input.shared && !mayShare(role)) throw new HttpError(403, NO_PERMISSION);
  const existing = await BoardView.findOne({ clientId: input.id });
  if (existing) {
    if (String(existing.owner) === String(user._id) && String(existing.board) === String(board._id)) return { status: 200, body: boardViewView(existing) };
    throw new HttpError(409, VIEW_ID_TAKEN);
  }
  await checkLimits({ board, user, shared: input.shared });
  try {
    const view = await BoardView.create({
      clientId: input.id, board: board._id, workspace: board.workspace, owner: user._id,
      name: input.name, shared: input.shared, view: input.view, filters: input.filters,
    });
    return { status: 201, body: boardViewView(view) };
  } catch (error) {
    if (isClash(error)) throw new HttpError(409, VIEW_ID_TAKEN);
    throw error;
  }
}

// The view `viewId` on this board that the person can see: their own, or a shared one.
async function findView(user, board, viewId) {
  const view = typeof viewId === 'string' ? await BoardView.findOne({ clientId: viewId, board: board._id }) : null;
  if (!view || (!view.shared && String(view.owner) !== String(user._id))) throw new HttpError(404, VIEW_GONE);
  return view;
}

/**
 * PATCH /api/boards/:id/views/:viewId. Its owner changes anything (sharing needs a role that may
 * edit); an owner or admin may only stop sharing someone else's shared view.
 */
export async function updateBoardView(user, boardId, viewId, changes) {
  const { board, role } = await boardAccess(user, boardId);
  const view = await findView(user, board, viewId);
  const mine = String(view.owner) === String(user._id);
  const unshareOnly = Object.keys(changes).length === 1 && changes.shared === false;
  if (!mine && !(ADMINS.includes(role) && unshareOnly)) throw new HttpError(403, NOT_YOUR_VIEW);
  if (changes.shared && !view.shared) {
    if (!mayShare(role)) throw new HttpError(403, NO_PERMISSION);
    await checkLimits({ board, user, shared: true, except: view._id });
  }
  const updated = await BoardView.findOneAndUpdate({ _id: view._id }, { $set: changes }, { returnDocument: 'after', runValidators: true });
  if (!updated) throw new HttpError(404, VIEW_GONE);
  return boardViewView(updated);
}

/** DELETE /api/boards/:id/views/:viewId: by its owner, or a shared one by an owner or admin. */
export async function deleteBoardView(user, boardId, viewId) {
  const { board, role } = await boardAccess(user, boardId);
  const view = await findView(user, board, viewId);
  if (String(view.owner) !== String(user._id) && !(view.shared && ADMINS.includes(role))) throw new HttpError(403, NOT_YOUR_VIEW);
  await BoardView.deleteOne({ _id: view._id });
  return { id: view.clientId };
}
