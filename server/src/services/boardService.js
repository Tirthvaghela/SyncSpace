import mongoose from 'mongoose';
import { DATE_PATTERN, DISPLAY_ID_PATTERN, isCalendarDate, MAX_CARDS_PER_BOARD } from '../models/constants.js';
import { myCardsCursor } from '../validators/card.js';
import { ActivityLog, Board, Card, Comment, List, Membership, MutationRecord, Workspace } from '../models/index.js';
import { HttpError } from '../utils/httpError.js';
import { hashToken } from '../utils/tokenHash.js';
import { starterLists } from './boardTemplates.js';
import { claimMutation, completeMutation, finishedMutation, releaseMutation } from './mutationRecords.js';
import { supportsTransactions } from './workspaceService.js';
import { logger } from '../utils/logger.js';

// The same table as the frontend (client/src/lib/permissions.js): 'board:create' and
// 'card:edit' are both for these roles.
export const EDITORS = ['owner', 'admin', 'member'];
const CREATORS = EDITORS;
const NO_PERMISSION = "You don't have permission to do that.";
const NOT_FOUND = 'This board does not exist or was removed.';
const CARD_GONE = 'This card does not exist or was removed.';
// The mock's limit for a card's history (client/src/mocks/handlers/boards.js).
export const CARD_ACTIVITY_LIMIT = 20;

// A rapid double submit sends the same name and template twice. A second identical request
// from the same person within this window gets the first board back instead of a new one.
export const REPEAT_WINDOW_MS = 10_000;
const STILL_CREATING = 'This board is still being created. Try again in a moment.';

// The workspace comes from the session's active workspace, never from the request.
export async function workspaceAccess(user) {
  const id = user.activeWorkspace;
  const [workspace, membership] = id
    ? await Promise.all([Workspace.exists({ _id: id }), Membership.findOne({ user: user._id, workspace: id })])
    : [];
  if (!workspace || !membership) throw new HttpError(403, 'Join a workspace first.');
  return { workspaceId: id, role: membership.role };
}

// ---------- views: exactly the fields the frontend reads (see README) ----------

// The mock's `sharedWithGuests` is one flag; the model lists the Viewers who may open the
// board. A Viewer only ever receives boards shared with them, so for them it is true.
export const boardView = (board, { role, userId }) => ({
  id: String(board._id),
  workspaceId: String(board.workspace),
  name: board.name,
  startDate: board.startDate,
  endDate: board.endDate,
  version: board.version,
  sharedWithGuests: role === 'viewer' ? board.viewers.some((v) => String(v) === String(userId)) : board.viewers.length > 0,
});

// Lists added in the app keep the id the client chose; template lists use their own id.
export const listId = (list) => list.clientId ?? String(list._id);
export const listView = (list) => ({
  id: listId(list), boardId: String(list.board), name: list.name, position: list.position,
  archived: list.archived, stage: list.stage, collapsed: list.collapsed,
});

export const cardView = (card, { listIds, displayIds, doneLists, comments }) => ({
  id: card.displayId,
  boardId: String(card.board),
  listId: listIds.get(String(card.list)),
  position: card.position,
  title: card.title,
  description: card.description,
  priority: card.priority,
  labels: card.labels,
  assigneeIds: card.assignees.map(String),
  startDate: card.startDate,
  dueDate: card.dueDate,
  dependencyIds: card.dependencies.map((d) => displayIds.get(String(d))).filter(Boolean),
  checklist: card.checklist.map(({ id, text, done }) => ({ id, text, done })),
  version: card.version,
  createdAt: card.createdAt.toISOString(),
  updatedAt: card.updatedAt.toISOString(),
  done: doneLists.has(String(card.list)),
  // When it was completed: only while it is done, and null when that was never recorded.
  completedAt: doneLists.has(String(card.list)) && card.completedAt ? card.completedAt.toISOString() : null,
  commentCount: comments.get(String(card._id)) ?? 0,
});

// Owners, Admins and Members see every board of the workspace; Viewers only shared ones.
const visibleTo = (workspaceId, { role, userId }) => (role === 'viewer' ? { workspace: workspaceId, viewers: userId } : { workspace: workspaceId });

// ---------- GET /api/boards ----------

// "Today" for counting overdue cards. Due dates are calendar dates with no time zone, so the
// person's own date decides (GET /api/boards?today=YYYY-MM-DD). Anything that isn't a real date
// within a day of the server's own UTC date is ignored, and the UTC date is used.
export function readToday(value, now = new Date()) {
  const utc = now.toISOString().slice(0, 10);
  if (typeof value !== 'string' || !DATE_PATTERN.test(value) || !isCalendarDate(value)) return utc;
  const days = Math.round((Date.parse(`${value}T00:00:00Z`) - Date.parse(`${utc}T00:00:00Z`)) / 86_400_000);
  return Math.abs(days) <= 1 ? value : utc;
}

/** Every board the person can see, with counts: total, done, review, progress, and overdue (not done, due before `today`). */
export async function listBoards(user, { today = readToday() } = {}) {
  const { workspaceId, role } = await workspaceAccess(user);
  const who = { role, userId: user._id };
  const boards = await Board.find(visibleTo(workspaceId, who)).sort({ createdAt: 1, _id: 1 });
  const ids = boards.map((b) => b._id);
  const [lists, cards] = await Promise.all([
    List.find({ board: { $in: ids } }, { board: 1, stage: 1 }),
    Card.find({ board: { $in: ids } }, { board: 1, list: 1, dueDate: 1 }),
  ]);
  const stageOf = new Map(lists.map((l) => [String(l._id), l.stage]));
  return boards.map((board) => {
    const own = cards.filter((c) => String(c.board) === String(board._id));
    const stage = (name) => own.filter((c) => stageOf.get(String(c.list)) === name).length;
    const overdue = own.filter((c) => c.dueDate && c.dueDate < today && stageOf.get(String(c.list)) !== 'done').length;
    return { ...boardView(board, who), counts: { total: own.length, done: stage('done'), review: stage('review'), progress: stage('progress'), overdue } };
  });
}

// ---------- GET /api/boards/:id ----------

/**
 * The board `id` in the person's active workspace, checked like the frontend's findBoard:
 * 404 when it is not there (or the id is malformed), 403 when a Viewer may not open it, and
 * with `edit`, 403 unless the role may change it. Resolves with `{ board, role, workspaceId }`.
 */
export async function boardAccess(user, id, { edit = false } = {}) {
  const { workspaceId, role } = await workspaceAccess(user);
  const board = typeof id === 'string' && /^[a-f0-9]{24}$/.test(id) ? await Board.findOne({ _id: id, workspace: workspaceId }) : null;
  if (!board) throw new HttpError(404, NOT_FOUND);
  if (role === 'viewer' && !board.viewers.some((v) => String(v) === String(user._id))) throw new HttpError(403, NO_PERMISSION);
  if (edit && !EDITORS.includes(role)) throw new HttpError(403, NO_PERMISSION);
  return { board, role, workspaceId };
}

/** The public view of one card, with the same fields as in GET /api/boards/:id. */
export async function cardResponse(card) {
  const [list, dependencies, comments] = await Promise.all([
    List.findById(card.list),
    card.dependencies.length ? Card.find({ _id: { $in: card.dependencies } }, { displayId: 1 }) : [],
    Comment.countDocuments({ card: card._id }),
  ]);
  return cardView(card, {
    listIds: new Map(list ? [[String(list._id), listId(list)]] : []),
    displayIds: new Map(dependencies.map((d) => [String(d._id), d.displayId])),
    doneLists: new Set(list?.stage === 'done' ? [String(list._id)] : []),
    comments: new Map([[String(card._id), comments]]),
  });
}

export async function getBoard(user, id) {
  const { board, role } = await boardAccess(user, id);
  const who = { role, userId: user._id };

  const [lists, cards] = await Promise.all([
    List.find({ board: board._id }).sort({ position: 1, _id: 1 }),
    // Never more than the limit enforced when cards are created (createCard).
    Card.find({ board: board._id }).sort({ position: 1, _id: 1 }).limit(MAX_CARDS_PER_BOARD),
  ]);
  const counts = await Comment.aggregate([{ $match: { card: { $in: cards.map((c) => c._id) } } }, { $group: { _id: '$card', n: { $sum: 1 } } }]);
  const context = {
    listIds: new Map(lists.map((l) => [String(l._id), listId(l)])),
    displayIds: new Map(cards.map((c) => [String(c._id), c.displayId])),
    doneLists: new Set(lists.filter((l) => l.stage === 'done').map((l) => String(l._id))),
    comments: new Map(counts.map(({ _id, n }) => [String(_id), n])),
  };
  return {
    board: boardView(board, who),
    lists: lists.map(listView),
    // A card whose list is not on this board could not be shown, so it is left out.
    cards: cards.filter((c) => context.listIds.has(String(c.list))).map((c) => cardView(c, context)),
  };
}

// ---------- POST /api/boards ----------

// Repeats are recognised through the existing MutationRecord store. The frontend sends no
// clientMutationId for this request, so the server derives one from what makes two
// requests the same: the workspace, the template and the name. The record's unique index
// on { user, clientMutationId } lets exactly one of two simultaneous requests through.
function repeatKey(workspaceId, { name, template }) {
  const material = `POST /boards ${workspaceId} ${template} ${name}`;
  return { clientMutationId: `board-create-${hashToken(material).slice(0, 40)}`, requestHash: hashToken(material) };
}

// The writes: the board, its starter lists in order, and the finished repeat record.
async function insertBoard({ workspaceId, user, input, record, who, session, created }) {
  const [board] = await Board.create([{ workspace: workspaceId, name: input.name }], { session });
  created.board = board._id;
  await List.insertMany(starterLists(input.template).map((list) => ({ ...list, board: board._id })), { session, ordered: true });
  const body = boardView(board, who);
  await completeMutation(record, { status: 201, body, board: board._id }, session);
  return body;
}

// Without a transaction, a failed step removes what the earlier steps wrote. Each removal
// matches only this request's own board.
async function undo({ workspaceId, created }) {
  if (!created.board) return;
  try {
    await List.deleteMany({ board: created.board });
    await Board.deleteOne({ _id: created.board, workspace: workspaceId });
  } catch (error) {
    logger.error('boards.undo_failed', `Could not undo a failed board creation (board ${created.board}): ${error.message}`);
  }
}

/**
 * Creates a board with the template's starter lists in the person's active workspace, all or
 * nothing. Resolves with `{ board, created }`, where `board` is the public view; `created` is
 * false when the request repeats one from the last REPEAT_WINDOW_MS, which gets the same board.
 */
export async function createBoard(user, input) {
  const { workspaceId, role } = await workspaceAccess(user);
  if (!CREATORS.includes(role)) throw new HttpError(403, NO_PERMISSION);
  const who = { role, userId: user._id };
  const key = repeatKey(workspaceId, input);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { record, existing } = await claimMutation({ user, clientMutationId: key.clientMutationId, hash: key.requestHash, ttlMs: REPEAT_WINDOW_MS, busy: STILL_CREATING });
    if (existing) {
      const finished = await finishedMutation(existing, STILL_CREATING);
      // The same board again, if it still exists. If the first request failed, try ourselves.
      if (finished && await Board.exists({ _id: finished.board, workspace: workspaceId })) return { board: finished.body, created: false };
      if (finished) await MutationRecord.deleteOne({ _id: finished._id });
      continue;
    }

    const job = { workspaceId, user, input, record, who, created: {} };
    try {
      const board = await supportsTransactions()
        ? await mongoose.connection.transaction((session) => insertBoard({ ...job, session, created: {} }))
        : await insertBoard(job).catch(async (error) => { await undo(job); throw error; });
      return { board, created: true };
    } catch (error) {
      await releaseMutation(record); // lets a retry start afresh
      throw error;
    }
  }
  throw new HttpError(409, STILL_CREATING);
}

// ---------- GET /api/cards/mine and GET /api/activity (Home) ----------

// The ids of the boards in the active workspace this person may open.
export async function visibleBoardIds(user) {
  const { workspaceId, role } = await workspaceAccess(user);
  return (await Board.find(visibleTo(workspaceId, { role, userId: user._id }), { _id: 1 })).map((b) => b._id);
}

// Cards per page of GET /api/cards/mine: fixed here, never chosen by the request.
export const MY_TASKS_PAGE = 200;

/**
 * GET /api/cards/mine: the cards assigned to this person on boards they may open, oldest first, in
 * the card shape of GET /api/boards/:id plus `doneListId`, the board's first "done" list that is not
 * archived (Home's "complete" button moves a card there), or null. Paged: resolves with
 * `{ items, next }` (as search does), at most MY_TASKS_PAGE items; `next` is the cursor for
 * `?after=` while more remain, else null. `after` is { createdAt, id } from readMyCardsQuery.
 */
export async function myCards(user, { after = null } = {}) {
  const boards = await visibleBoardIds(user);
  const from = after ? { $or: [{ createdAt: { $gt: after.createdAt } }, { createdAt: after.createdAt, _id: { $gt: after.id } }] } : {};
  const page = await Card.find({ board: { $in: boards }, assignees: user._id, ...from }).sort({ createdAt: 1, _id: 1 }).limit(MY_TASKS_PAGE + 1);
  const cards = page.slice(0, MY_TASKS_PAGE);
  const next = page.length > MY_TASKS_PAGE ? myCardsCursor(cards.at(-1)) : null;
  if (!cards.length) return { items: [], next: null };
  const ids = [...new Set(cards.map((c) => String(c.board)))];
  const [lists, dependencies, counts] = await Promise.all([
    List.find({ board: { $in: ids } }).sort({ position: 1, _id: 1 }),
    Card.find({ _id: { $in: cards.flatMap((c) => c.dependencies) } }, { displayId: 1 }),
    Comment.aggregate([{ $match: { card: { $in: cards.map((c) => c._id) } } }, { $group: { _id: '$card', n: { $sum: 1 } } }]),
  ]);
  const context = {
    listIds: new Map(lists.map((l) => [String(l._id), listId(l)])),
    displayIds: new Map(dependencies.map((d) => [String(d._id), d.displayId])),
    doneLists: new Set(lists.filter((l) => l.stage === 'done').map((l) => String(l._id))),
    comments: new Map(counts.map(({ _id, n }) => [String(_id), n])),
  };
  const doneListOf = new Map();
  for (const list of lists) {
    if (list.stage === 'done' && !list.archived && !doneListOf.has(String(list.board))) doneListOf.set(String(list.board), listId(list));
  }
  const items = cards.filter((c) => context.listIds.has(String(c.list)))
    .map((c) => ({ ...cardView(c, context), doneListId: doneListOf.get(String(c.board)) ?? null }));
  return { items, next };
}

/**
 * GET /api/activity: up to 12 activity entries, newest first, from boards this person may
 * open, as `{ id, userId, boardId, cardId, text, createdAt }` like the mock. Entries come from
 * the ActivityLog collection; nothing writes to it yet, so this is empty until activity
 * logging is built.
 */
export async function listActivity(user) {
  const boards = await visibleBoardIds(user);
  return activityViews(await ActivityLog.find({ board: { $in: boards } }).sort({ createdAt: -1, _id: -1 }).limit(12));
}

// Entries in the mock's shape. `cardId` is the display id stored with the entry; entries
// written before it was stored fall back to their card, if that still exists.
async function activityViews(entries) {
  const missing = entries.filter((e) => e.card && !e.cardDisplayId).map((e) => e.card);
  const cards = missing.length ? await Card.find({ _id: { $in: missing } }, { displayId: 1 }) : [];
  const displayIds = new Map(cards.map((c) => [String(c._id), c.displayId]));
  return entries.map((e) => ({
    id: String(e._id), userId: String(e.actor), boardId: String(e.board),
    cardId: e.cardDisplayId ?? (e.card ? displayIds.get(String(e.card)) ?? null : null), text: e.text, createdAt: e.createdAt.toISOString(),
  }));
}

/**
 * GET /api/cards/:id/activity, where `id` is the card's display id: its latest 20 entries,
 * newest first, as the mock returns them. The card must exist and its board must be one the
 * person may open (a Viewer only when shared with them), as the mock's findCard requires, so a
 * deleted card has no history here (its entries stay in GET /api/activity). A card on another
 * workspace's board is reported like one that does not exist.
 */
export async function cardActivity(user, cardId) {
  const card = typeof cardId === 'string' && DISPLAY_ID_PATTERN.test(cardId) ? await Card.findOne({ displayId: cardId }, { board: 1 }) : null;
  if (!card) throw new HttpError(404, CARD_GONE);
  try {
    await boardAccess(user, String(card.board));
  } catch (error) {
    throw error.status === 404 ? new HttpError(404, CARD_GONE) : error;
  }
  return activityViews(await ActivityLog.find({ card: card._id }).sort({ createdAt: -1, _id: -1 }).limit(CARD_ACTIVITY_LIMIT));
}
