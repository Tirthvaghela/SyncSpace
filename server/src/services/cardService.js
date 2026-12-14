import mongoose from 'mongoose';
import { MAX_CARDS_PER_BOARD } from '../models/constants.js';
import { ActivityLog, Attachment, Board, Card, Comment, Counter, List, Membership, Notification, User } from '../models/index.js';
import { HttpError } from '../utils/httpError.js';
import { htmlToText } from '../utils/htmlText.js';
import { boardEvent, publishBoard, publishNotifications } from '../realtime/publish.js';
import { emailNotifications } from './notificationEmail.js';
import { boardAccess, cardResponse, listId } from './boardService.js';
import { starterLists } from './boardTemplates.js';
import { reserveListPositions } from './listPositions.js';
import { claimMutation, completeMutation, earlierMutation, finishedMutation, releaseMutation, requestHash } from './mutationRecords.js';
import { supportsTransactions } from './workspaceService.js';
import { logger } from '../utils/logger.js';

const STILL_SAVING = 'This change is still being saved. Try again in a moment.';
const LIST_GONE = 'That list no longer exists.';
const CARD_GONE = 'This card does not exist or was removed.';
const DISPLAY_ID = /^TND-[1-9]\d{0,15}$/;
// Changes as the frontend names them → the Card model's fields.
const FIELD = { title: 'title', description: 'description', priority: 'priority', startDate: 'startDate', dueDate: 'dueDate', labels: 'labels', assigneeIds: 'assignees', checklist: 'checklist' };
const START_AFTER_DUE = "The start date can't be after the due date.";
const DUE_BEFORE_START = "The due date can't be before the start date.";

// A card's start date may not be after its due date (both calendar dates, so compared as
// strings). With both in the change it is checked here; with one, the other is the stored one,
// so the rule goes into the update's own filter: two changes made at the same moment can never
// leave the card with its start after its due date. Resolves with that filter, or {}.
function datesFilter(changes) {
  const start = Object.hasOwn(changes, 'startDate');
  const due = Object.hasOwn(changes, 'dueDate');
  if (start && due) {
    if (changes.startDate && changes.dueDate && changes.startDate > changes.dueDate) throw new HttpError(400, START_AFTER_DUE);
    return {};
  }
  if (start && changes.startDate) return { $or: [{ dueDate: null }, { dueDate: { $gte: changes.startDate } }] };
  if (due && changes.dueDate) return { $or: [{ startDate: null }, { startDate: { $lte: changes.dueDate } }] };
  return {};
}

// A repeat of a finished request gets its original response; a repeat of one still running
// waits for it; a repeat of one that failed does the work itself.
export async function claimOrRepeat({ user, clientMutationId, hash, board }) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { record, existing } = await claimMutation({ user, clientMutationId, hash, board: board._id, busy: STILL_SAVING });
    if (record) return { record };
    const finished = await finishedMutation(existing, STILL_SAVING);
    if (finished) return { repeat: { status: finished.status, body: finished.body } };
  }
  throw new HttpError(409, STILL_SAVING);
}

// All or nothing: in a transaction where the database supports one, otherwise `undo` removes
// what was written before the failure.
export async function allOrNothing(work, undo) {
  if (await supportsTransactions()) return mongoose.connection.transaction((session) => work(session, {}));
  const done = {};
  try {
    return await work(null, done);
  } catch (error) {
    await removeRecords(done).then(() => undo(done)).catch((undoError) => logger.error('cards.undo_failed', `Could not undo a failed card write: ${undoError.message}`));
    throw error;
  }
}

// ---------- activity and notifications, as the mock writes them ----------
// (client/src/mocks/handlers/boards.js: addLog, describe and notify). They are written inside
// the same all-or-nothing step as the change itself, so a failed change leaves none behind,
// and a repeat of a finished change gets its stored answer without writing them again.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// The frontend's shortDate ("Dec 5") for a calendar date like "2026-12-05".
const shortDate = (iso) => (iso ? `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}` : '');

// The mock's text for one edited field.
function describeChange(key, before, after) {
  if (key === 'dueDate') return `changed due date ${shortDate(before) || 'none'} → ${shortDate(after) || 'none'}`;
  if (key === 'startDate') return `changed start date ${shortDate(before) || 'none'} → ${shortDate(after) || 'none'}`;
  if (key === 'priority') return `changed priority to ${after}`;
  if (key === 'checklist') {
    const toggled = after.find((i) => before.some((b) => b.id === i.id && b.done !== i.done));
    return toggled ? `${toggled.done ? 'checked' : 'unchecked'} "${toggled.text}"` : 'edited the checklist';
  }
  return `changed the ${key === 'assigneeIds' ? 'assignees' : key}`;
}

// One entry per text, all at the same moment and in order (the last is listed first, as in the
// mock). `card` is the card document, so the entry keeps its display id after a delete.
export async function logActivity({ user, board, card, texts, session, done }) {
  if (!texts.length) return;
  const at = new Date();
  const logs = await ActivityLog.insertMany(texts.map((text) => ({
    actor: user._id, board: board._id, card: card._id, cardDisplayId: card.displayId, text, createdAt: at,
  })), { session });
  done.logs = [...(done.logs ?? []), ...logs.map((l) => l._id)];
}

// The mock's notify() for a new assignee: never the person making the change, only if their
// in-app preference for assignments is on, and only if they may open the board (a Viewer only
// when the board is shared with them).
async function notifyNewAssignees({ user, board, workspaceId, card, before, after, session, done }) {
  const added = after.filter((id) => !before.includes(id) && id !== String(user._id));
  if (!added.length) return [];
  const [people, memberships] = await Promise.all([
    User.find({ _id: { $in: added } }, { notificationPreferences: 1 }),
    Membership.find({ workspace: workspaceId, user: { $in: added } }, { user: 1, role: 1 }),
  ]);
  const roles = new Map(memberships.map((m) => [String(m.user), m.role]));
  const prefs = new Map(people.map((p) => [String(p._id), p.notificationPreferences]));
  const viewers = new Set(board.viewers.map(String));
  const recipients = added.filter((id) => roles.has(id) && (roles.get(id) !== 'viewer' || viewers.has(id)) && prefs.get(id)?.assignment?.inApp !== false);
  if (!recipients.length) return [];
  const notes = await Notification.insertMany(recipients.map((id) => ({
    recipient: id, type: 'assignment', actor: user._id, board: board._id, card: card._id, text: 'assigned you',
  })), { session });
  done.notes = notes.map((n) => n._id);
  return notes; // sent as notification:new once the change has committed
}

// Without a transaction, a failed change removes the activity and notifications it wrote.
async function removeRecords(done) {
  if (done.logs?.length) await ActivityLog.deleteMany({ _id: { $in: done.logs } });
  if (done.notes?.length) await Notification.deleteMany({ _id: { $in: done.notes } });
}

// Every change raises the board version by exactly one (README, "Board version").
export async function raiseBoardVersion(board, session) {
  const updated = await Board.findOneAndUpdate({ _id: board._id }, { $inc: { version: 1 } }, { returnDocument: 'after', session });
  if (!updated) throw new HttpError(404, 'This board does not exist or was removed.');
  return updated.version;
}
// A failed change never lowers the board version again. Another change may already have
// taken the next version and sent it to clients; lowering it would hand that number out twice,
// and a client that already has it would silently skip the second change. A skipped version
// is safe: clients see the gap and reload the board.

// How a move reads in the activity log. Lists are in the board's own order (List.position), so
// "back" is any move to an earlier list, whatever the lists are called; a card leaving a "done"
// list is reopened. Forward moves read as before: "moved TND-142 from In Progress to Review".
function moveText(displayId, from, to) {
  const fromName = from?.name ?? 'another list';
  const back = from && from.position > to.position ? ' back' : '';
  if (from?.stage === 'done' && to.stage !== 'done') return `reopened ${displayId}, moving it from ${fromName}${back} to ${to.name}`;
  return `moved ${displayId} from ${fromName}${back} to ${to.name}`;
}

// A list of this board, by the id the frontend knows: the client's id, or the database id.
function listOnBoard(board, id) {
  const ids = [{ clientId: id }];
  if (/^[a-f0-9]{24}$/.test(id)) ids.push({ _id: id });
  return List.findOne({ board: board._id, $or: ids });
}

// A position after every card in the list, unique even when cards are added at the same
// moment. One counter per list in the Counter collection only ever grows, and always starts
// above the list's highest position, so two requests can never get the same value.
export async function endOfList(board, list) {
  const last = await Card.findOne({ board: board._id, list: list._id }, { position: 1 }).sort({ position: -1 });
  const floor = Math.max(0, Math.ceil(last?.position ?? 0));
  for (let attempt = 0; ; attempt += 1) {
    try {
      const counter = await Counter.collection.findOneAndUpdate(
        { _id: `list-end:${list._id}` },
        [{ $set: { seq: { $add: [{ $max: [{ $ifNull: ['$seq', 0] }, floor] }, 1] } } }],
        { upsert: true, returnDocument: 'after' },
      );
      return counter.seq;
    } catch (error) {
      // Two first-time upserts can collide on _id; the second one simply tries again.
      if (error.code !== 11000 || attempt > 1) throw error;
    }
  }
}

/**
 * POST /api/boards/:id/cards. Creates a card at the end of a list of this board, assigned to
 * its creator as the mock does. Resolves with `{ status, body }`, body `{ card, version }`.
 */
export const BOARD_FULL = `This board has reached its limit of ${MAX_CARDS_PER_BOARD.toLocaleString('en')} cards. Delete some cards or start a new board.`;

export async function createCard(user, boardId, { clientMutationId, payload, input }) {
  const { board } = await boardAccess(user, boardId, { edit: true });
  const hash = requestHash('POST', `/boards/${board._id}/cards`, payload);
  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) return repeat;

  try {
    const list = await listOnBoard(board, input.listId);
    if (!list) throw new HttpError(400, LIST_GONE);
    // Taken outside any transaction: a failed request leaves a gap, never a duplicate.
    const [number, position] = await Promise.all([Counter.next('card'), endOfList(board, list)]);
    const fields = {
      displayId: `TND-${number}`, board: board._id, workspace: board.workspace, list: list._id, position, title: input.title, assignees: [user._id], descriptionText: '',
      completedAt: list.stage === 'done' ? new Date() : null, // added straight to a "done" list
    };

    const { result, events } = await allOrNothing(async (session, done) => {
      // The board's limit, counted in the transaction: the version write below makes two
      // creations at once conflict, so the second one counts again and is refused.
      if (await Card.countDocuments({ board: board._id }).session(session) >= MAX_CARDS_PER_BOARD) throw new HttpError(409, BOARD_FULL);
      const [card] = await Card.create([fields], { session });
      done.card = card._id;
      await logActivity({ user, board, card, texts: [`created ${card.displayId}`], session, done });
      const version = await raiseBoardVersion(board, session);
      // The list again, now that the card is written: a template applied since the check above
      // may have replaced the board's lists (applyBoardTemplate). In a transaction, a template
      // committed after this one began makes the version write above conflict, and the whole
      // step runs again with fresh data, this check included; one still running waits behind
      // it. Without transactions, the card is written before this read and the template reads
      // the cards after deleting the lists, so at least one of the two sees the other and is
      // undone: no card is left on a list that no longer exists.
      if (!await List.exists({ _id: list._id, board: board._id }).session(session)) throw new HttpError(400, LIST_GONE);
      const body = { card: await cardResponse(card), version };
      await completeMutation(record, { status: 201, body }, session);
      return { result: { status: 201, body }, events: [boardEvent({ board, user, clientMutationId, name: 'card:created', version, card: body.card })] };
    }, async (done) => {
      if (done.card) await Card.deleteOne({ _id: done.card });
    });
    publishBoard(board._id, events); // committed, and the first time: repeats return before this
    return result;
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}

// The card with display id `cardId`, if the person may change it.
async function cardForEdit(user, cardId) {
  const card = typeof cardId === 'string' && DISPLAY_ID.test(cardId) ? await Card.findOne({ displayId: cardId }) : null;
  if (!card) throw new HttpError(404, CARD_GONE);
  try {
    return { card, ...await boardAccess(user, String(card.board), { edit: true }) };
  } catch (error) {
    // A card on another workspace's board is reported like one that does not exist.
    throw error.status === 404 ? new HttpError(404, CARD_GONE) : error;
  }
}

/**
 * PATCH /api/cards/:id, where `id` is the card's display id ("TND-142"). Applies the changes,
 * raises the card version and the board version by one each (last writer wins, as the README
 * says). Resolves with `{ status, body }`, body `{ card, version }`.
 */
export async function updateCard(user, cardId, { clientMutationId, payload, changes }) {
  const { card, board, workspaceId } = await cardForEdit(user, cardId);
  const hash = requestHash('PATCH', `/cards/${card.displayId}`, payload);
  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) return repeat;

  try {
    if (changes.assigneeIds?.length) {
      const members = await Membership.countDocuments({ workspace: workspaceId, user: { $in: changes.assigneeIds } });
      if (members !== changes.assigneeIds.length) throw new HttpError(400, 'The assigneeIds value is not valid.');
    }
    const set = Object.fromEntries(Object.entries(changes).map(([key, value]) => [FIELD[key], value]));
    // Search reads the description as plain text; it changes with it, and is undone with it
    // (done.previous below covers every field set here).
    if ('description' in changes) set.descriptionText = htmlToText(changes.description);
    const dates = datesFilter(changes);

    const { result, events, notes } = await allOrNothing(async (session, done) => {
      const before = await Card.findOneAndUpdate({ _id: card._id, board: board._id, ...dates }, { $set: set, $inc: { version: 1 } }, { returnDocument: 'before', runValidators: true, session });
      if (!before) {
        // Gone, or its other date makes this one impossible.
        if (dates.$or && await Card.exists({ _id: card._id, board: board._id }).session(session)) {
          throw new HttpError(400, 'startDate' in changes ? START_AFTER_DUE : DUE_BEFORE_START);
        }
        throw new HttpError(404, CARD_GONE);
      }
      done.previous = Object.fromEntries(Object.keys(set).map((field) => [field, before[field]]));
      done.cardVersion = before.version + 1;
      const old = (key) => (key === 'assigneeIds' ? before.assignees.map(String) : before[FIELD[key]]);
      await logActivity({ user, board, card, texts: Object.keys(changes).map((key) => describeChange(key, old(key), changes[key])), session, done });
      const notes = changes.assigneeIds
        ? await notifyNewAssignees({ user, board, workspaceId, card, before: old('assigneeIds'), after: changes.assigneeIds, session, done })
        : [];
      const version = await raiseBoardVersion(board, session);
      const after = await Card.findById(card._id).session(session);
      const body = { card: await cardResponse(after), version };
      await completeMutation(record, { status: 200, body }, session);
      // The old values of every field sent, by the frontend's names and shapes, as the mock sends them.
      const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, publicValue(key, before)]));
      return { result: { status: 200, body }, events: [boardEvent({ board, user, clientMutationId, name: 'card:updated', version, card: body.card, previous })], notes };
    }, async (done) => {
      // Only if nobody has changed the card since: a later write is never overwritten.
      if (done.previous) await Card.updateOne({ _id: card._id, version: done.cardVersion }, { $set: done.previous, $inc: { version: -1 } });
    });
    // Committed, and the first time only (repeats return before this). The mock notifies first:
    // waited for, so notification:new always goes out before card:updated (it never throws).
    await publishNotifications(notes);
    publishBoard(board._id, events);
    await emailNotifications(notes); // hands the emails over; delivery runs in the background
    return result;
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}

// A card field as the frontend has it (the card view's names and shapes), from the stored card.
function publicValue(key, card) {
  if (key === 'assigneeIds') return card.assignees.map(String);
  if (key === 'labels') return [...card.labels];
  if (key === 'checklist') return card.checklist.map(({ id, text, done }) => ({ id, text, done }));
  return card[FIELD[key]];
}

// The same rule as the frontend (client/src/lib/fractional.js): neighbours closer than this,
// or at the same position, mean the list must be renumbered. Ties are ordered by id, as the
// frontend's byPosition does.
export const MIN_GAP = 1e-6;
const byPosition = (a, b) => a.position - b.position || (a.displayId < b.displayId ? -1 : 1);
const needsRebalance = (sorted) => sorted.some((card, i) => i > 0 && card.position - sorted[i - 1].position < MIN_GAP);

/**
 * PATCH /api/cards/:id/move. Puts the card in `listId` (a list of the same board) at the
 * position the client chose, and raises the card version and the board version by one. When
 * that leaves two cards of the list too close or equal, the list is renumbered 1, 2, 3... as
 * the mock does, which raises the board version once more. Resolves with `{ status, body }`,
 * body `{ card, version }`.
 */
export async function moveCard(user, cardId, { clientMutationId, payload, input }) {
  const { card, board } = await cardForEdit(user, cardId);
  const hash = requestHash('PATCH', `/cards/${card.displayId}/move`, payload);
  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) return repeat;

  try {
    const list = await listOnBoard(board, input.listId);
    if (!list) throw new HttpError(400, LIST_GONE);

    const { result, events } = await allOrNothing(async (session, done) => {
      // The board first: in a transaction, two moves on one board then conflict here and one
      // is retried after the other, so each sees the other's position.
      let version = await raiseBoardVersion(board, session);
      // One write moves the card and keeps its completion time right, decided by MongoDB from the
      // list the card is in at that moment: entering a "done" list records now, moving between
      // done lists keeps it, leaving one clears it (the card is reopened).
      const doneLists = (await List.find({ board: board._id, stage: 'done' }, { _id: 1 }).session(session).lean()).map((l) => l._id);
      const completedAt = list.stage === 'done' ? { $cond: [{ $in: ['$list', doneLists] }, '$completedAt', '$$NOW'] } : null;
      const before = await Card.findOneAndUpdate(
        { _id: card._id, board: board._id },
        [{ $set: { list: list._id, position: input.position, version: { $add: ['$version', 1] }, completedAt } }],
        { returnDocument: 'before', session, updatePipeline: true },
      );
      if (!before) throw new HttpError(404, CARD_GONE);
      // Everything the move changes, so an undo (without transactions) puts it all back.
      done.previous = { list: before.list, position: before.position, completedAt: before.completedAt ?? null };
      done.cardVersion = before.version + 1;
      const from = await List.findById(before.list, { name: 1, clientId: 1, stage: 1, position: 1 }).session(session);
      if (String(before.list) !== String(list._id)) {
        await logActivity({ user, board, card, texts: [moveText(card.displayId, from, list)], session, done });
      }
      // The move itself, as the card is before any renumbering (the mock's first card:moved).
      const moved = await cardResponse(await Card.findById(card._id).session(session));
      const events = [boardEvent({ board, user, clientMutationId, name: 'card:moved', version, card: moved, fromListId: from ? listId(from) : String(before.list) })];

      const siblings = (await Card.find({ board: board._id, list: list._id }, { position: 1, displayId: 1 }).session(session)).sort(byPosition);
      if (needsRebalance(siblings)) {
        // Renumbering keeps the order, so it is not undone if a later step fails.
        await Card.bulkWrite(siblings.map((c, i) => ({ updateOne: { filter: { _id: c._id }, update: { $set: { position: i + 1 } } } })), { session });
        version = await raiseBoardVersion(board, session);
        // A second event with the next version and no clientMutationId, so the sender applies it too.
        events.push(boardEvent({ board, user, clientMutationId: undefined, name: 'card:moved', version, rebalanced: siblings.map((c, i) => ({ id: c.displayId, position: i + 1 })) }));
      }
      const after = await Card.findById(card._id).session(session);
      const body = { card: await cardResponse(after), version };
      await completeMutation(record, { status: 200, body }, session);
      return { result: { status: 200, body }, events };
    }, async (done) => {
      // Only if nobody has changed the card since: a later write is never overwritten.
      if (done.previous) await Card.updateOne({ _id: card._id, version: done.cardVersion }, { $set: done.previous, $inc: { version: -1 } });
    });
    publishBoard(board._id, events);
    return result;
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}

// Puts back documents removed by a failed delete, exactly as they were. Inserting never
// overwrites: a document that exists again (by _id or display id) is left as it is.
export async function putBack(collection, docs) {
  if (!docs.length) return;
  try {
    await collection.insertMany(docs, { ordered: false });
  } catch (error) {
    if (error.code !== 11000 && !error.writeErrors?.every((e) => e.code === 11000)) throw error;
  }
}

// Another workspace's board is reported like a card that does not exist.
async function editableBoard(user, boardId) {
  try {
    return await boardAccess(user, String(boardId), { edit: true });
  } catch (error) {
    throw error.status === 404 ? new HttpError(404, CARD_GONE) : error;
  }
}

/**
 * DELETE /api/cards/:id, where `id` is the card's display id. Deletes the card and its
 * comments, as the mock does, and raises the board version by one. Resolves with
 * `{ status, body }`, body `{ version }`.
 *
 * As in the mock, a repeat is recognised before the card is looked up: a delete sent again
 * after a lost response gets the original answer, not 404, even though the card is gone.
 */
export async function deleteCard(user, cardId, { clientMutationId, payload }) {
  if (typeof cardId !== 'string' || !DISPLAY_ID.test(cardId)) throw new HttpError(404, CARD_GONE);
  const hash = requestHash('DELETE', `/cards/${cardId}`, payload);
  const card = await Card.findOne({ displayId: cardId });
  if (!card) {
    const earlier = await earlierMutation({ user, clientMutationId, hash, busy: STILL_SAVING });
    if (!earlier) throw new HttpError(404, CARD_GONE);
    await editableBoard(user, earlier.board); // access is checked again before answering
    return { status: earlier.status, body: earlier.body };
  }
  const { board } = await editableBoard(user, card.board);
  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) return repeat;

  try {
    const { result, events } = await allOrNothing(async (session, done) => {
      // The board first, as for moves: in a transaction, changes to one board queue here.
      const version = await raiseBoardVersion(board, session);
      const removed = await Card.findOneAndDelete({ _id: card._id, board: board._id }, { session }).lean();
      if (!removed) throw new HttpError(404, CARD_GONE);
      done.card = removed;
      const comments = await Comment.find({ card: card._id }).session(session).lean();
      await Comment.deleteMany({ _id: { $in: comments.map((c) => c._id) } }, { session });
      done.comments = comments;
      // Its files stop being listed and are deleted from Cloudinary by the cleanup job
      // (src/services/attachmentService.js) a minute later, so an undo of this step (below)
      // always comes before the job.
      const files = await Attachment.find({ card: card._id, status: { $in: ['pending', 'ready'] } }, { status: 1, cleanupAt: 1 }).session(session).lean();
      if (files.length) {
        await Attachment.updateMany({ _id: { $in: files.map((f) => f._id) } }, { $set: { status: 'deleting', cleanupAt: new Date(Date.now() + 60_000) } }, { session });
        done.files = files;
      }
      // The entry keeps the card's display id, so it still names the card once it is gone.
      await logActivity({ user, board, card: removed, texts: [`deleted ${removed.displayId}`], session, done });
      const body = { version };
      await completeMutation(record, { status: 200, body }, session);
      return { result: { status: 200, body }, events: [boardEvent({ board, user, clientMutationId, name: 'card:deleted', version, cardId: removed.displayId })] };
    }, async (done) => {
      if (done.card) await putBack(Card.collection, [done.card]);
      if (done.comments) await putBack(Comment.collection, done.comments);
      if (done.files) {
        await Attachment.bulkWrite(done.files.map((f) => ({
          updateOne: { filter: { _id: f._id, status: 'deleting' }, update: { $set: { status: f.status, cleanupAt: f.cleanupAt } } },
        })));
      }
    });
    publishBoard(board._id, events);
    return result;
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}

/**
 * POST /api/boards/:id/template, as the mock does: replaces every list of a board that has no
 * cards with the template's starter lists, and raises the board version by one. Resolves with
 * null. A board with cards is refused with 409, so no card is ever left without a list.
 */
export async function applyBoardTemplate(user, boardId, { template }) {
  const { board } = await boardAccess(user, boardId, { edit: true });
  const { events } = await allOrNothing(async (session, done) => {
    // The board first, as for card writes: in a transaction, changes to one board queue here,
    // so a card added at the same moment is seen by the check below.
    const version = await raiseBoardVersion(board, session);
    if (await Card.exists({ board: board._id }).session(session)) throw new HttpError(409, 'This board already has cards.');
    const old = await List.find({ board: board._id }).session(session).lean();
    done.removed = old;
    // A list added in the app while this runs is placed after every old list, so if this is
    // undone and the old lists come back, no two lists share a position.
    await reserveListPositions(board._id, Math.max(0, ...old.map((l) => Math.ceil(l.position))));
    await List.deleteMany({ _id: { $in: old.map((l) => l._id) } }, { session });
    // The new lists get their ids here, before they are written, so an undo removes exactly
    // these (even if only some were written) and never a list another request added meanwhile.
    const fresh = starterLists(template).map((list) => ({ ...list, _id: new mongoose.Types.ObjectId(), board: board._id }));
    done.created = fresh.map((l) => l._id);
    await List.insertMany(fresh, { session, ordered: true });
    // The cards again, now that the old lists are gone. Without transactions, a card added at
    // the same moment (createCard) may have been written after the check above; then this
    // template is undone (the old lists put back) rather than leave that card without its list.
    // In a transaction this sees the same as the check above.
    if (await Card.exists({ board: board._id }).session(session)) throw new HttpError(409, 'This board already has cards.');
    // The frontend sends no clientMutationId here; clients reload the board on list:moved.
    return { events: [boardEvent({ board, user, clientMutationId: undefined, name: 'list:moved', version, reload: true })] };
  }, async (done) => {
    // Only the lists this request wrote are removed (by their ids, chosen before writing); lists
    // other requests added meanwhile stay. Then the old lists are put back exactly as they were.
    if (done.created) await List.deleteMany({ board: board._id, _id: { $in: done.created } });
    if (done.removed) await putBack(List.collection, done.removed);
  });
  publishBoard(board._id, events);
  return null;
}
