import { CLIENT_ID_PATTERN, DISPLAY_ID_PATTERN, MAX_COMMENTS_PER_CARD, REACTIONS } from '../models/constants.js';
import { Card, Comment, Membership, Notification, User } from '../models/index.js';
import { boardEvent, publishBoard, publishNotifications } from '../realtime/publish.js';
import { emailNotifications } from './notificationEmail.js';
import { HttpError } from '../utils/httpError.js';
import { boardAccess } from './boardService.js';
import { allOrNothing, claimOrRepeat, logActivity, putBack, raiseBoardVersion } from './cardService.js';
import { completeMutation, earlierMutation, releaseMutation, requestHash } from './mutationRecords.js';

// Comments on a card, as the frontend's mock handles them (client/src/mocks/handlers/boards.js,
// the /comments routes, mentions() and shared.js notify()). Reading needs the board to be one
// the person may open (a Viewer only when shared with them); writing needs a role that may edit
// (owners, admins and members), and editing or deleting needs the person to be the author.

export const COMMENT_GONE = 'This comment was removed.';
export const COMMENT_ID_TAKEN = 'A comment with this id already exists.';
export const NOT_YOUR_COMMENT = 'You can only change your own comments.';
const CARD_GONE = 'This card does not exist or was removed.';
const STILL_SAVING = 'This change is still being saved. Try again in a moment.';

const isCommentIdClash = (error) => error?.code === 11000 && Boolean(error.keyPattern?.clientId);

// Reactions grouped by emoji, in the order they are offered, each with who reacted (oldest first).
const reactionsView = (reactions = []) => REACTIONS
  .map((emoji) => ({ emoji, userIds: reactions.filter((r) => r.emoji === emoji).map((r) => String(r.user)) }))
  .filter((r) => r.userIds.length);

/** A comment in the mock's shape: `{ id, cardId, authorId, createdAt, text, reply, edited, reactions }`. */
export const commentView = (comment, card) => ({
  id: comment.clientId,
  cardId: card.displayId,
  authorId: String(comment.author),
  createdAt: comment.createdAt.toISOString(),
  text: comment.text,
  reply: comment.reply,
  edited: Boolean(comment.editedAt),
  reactions: reactionsView(comment.reactions),
});

// The card with display id `cardId` and its board, checked like the mock's findCard: an unknown
// or malformed card is 404 "This card does not exist or was removed."; a card whose board is not
// in the person's active workspace gets the board's 404, and boardAccess decides 403.
async function cardWithBoard(user, cardId, { edit }) {
  const card = typeof cardId === 'string' && DISPLAY_ID_PATTERN.test(cardId) ? await Card.findOne({ displayId: cardId }) : null;
  if (!card) throw new HttpError(404, CARD_GONE);
  return { card, ...await boardAccess(user, String(card.board), { edit }) };
}

const findComment = (id) => (typeof id === 'string' && CLIENT_ID_PATTERN.test(id) ? Comment.findOne({ clientId: id }) : null);

// A comment the person may change: it must exist (404 "This comment was removed."), its board
// must be one they may edit (the board's 404, or 403), and they must be its author (403).
async function commentForChange(user, comment) {
  const card = await Card.findById(comment.card);
  if (!card) throw new HttpError(404, COMMENT_GONE);
  const access = await boardAccess(user, String(card.board), { edit: true });
  if (String(comment.author) !== String(user._id)) throw new HttpError(403, NOT_YOUR_COMMENT);
  return { card, ...access };
}

// A repeat of a change whose comment has gone since (deleted, or its card deleted) still gets its
// original answer, once access to the board is checked again, as the mock does.
async function repeatOfGone(user, { clientMutationId, hash, gone = COMMENT_GONE }) {
  const earlier = await earlierMutation({ user, clientMutationId, hash, busy: STILL_SAVING });
  if (!earlier?.board) throw new HttpError(404, gone);
  await boardAccess(user, String(earlier.board), { edit: true });
  return { status: earlier.status, body: earlier.body };
}

// ---------- mentions and notifications, as the mock's mentions() and notify() ----------

// The mock's /@(\w+)/g: the word after each @, compared case-sensitively with first names.
const namesIn = (text) => new Set([...text.matchAll(/@(\w+)/g)].map((match) => match[1]));

/**
 * Who `text` mentions, and the notifications this comment writes. Mentioned are the people whose
 * first name follows an @ in `text` but not in `skip` (the text before an edit), other than the
 * author, who may open the board: workspace members, a Viewer only when the board is shared with
 * them. Everyone with that first name is mentioned. Each is notified ("mentioned you in") only if
 * their in-app preference for mentions is on, but listed in `mentioned` either way, as in the
 * mock. With `assignees` (a new comment), each assignee who was not mentioned, is not the author
 * and may open the board is notified "commented on" ("replied in" for a reply) if their in-app
 * preference for comments is on. Every notification quotes the comment's text.
 */
async function mentionsAndNotes({ user, board, card, text, reply, skip = '', assignees = [], session, done }) {
  const before = namesIn(skip);
  const wanted = new Set([...namesIn(text)].filter((name) => !before.has(name)));
  if (!wanted.size && !assignees.length) return { mentioned: [], notes: [] };

  const people = await User.find(
    { $or: [{ firstName: { $in: [...wanted] } }, { _id: { $in: assignees } }] },
    { firstName: 1, notificationPreferences: 1 },
  ).sort({ _id: 1 }).session(session);
  const memberships = await Membership.find({ workspace: board.workspace, user: { $in: people.map((p) => p._id) } }, { user: 1, role: 1 }).session(session);
  const roles = new Map(memberships.map((m) => [String(m.user), m.role]));
  const shared = new Set(board.viewers.map(String));
  const prefs = new Map(people.map((p) => [String(p._id), p.notificationPreferences]));
  const author = String(user._id);
  const mayOpen = (id) => roles.has(id) && (roles.get(id) !== 'viewer' || shared.has(id));
  const wants = (id, type) => prefs.get(id)?.[type]?.inApp !== false;

  const mentioned = people.map((p) => String(p._id)).filter((id, i) => wanted.has(people[i].firstName) && id !== author && mayOpen(id));
  const rows = mentioned.filter((id) => wants(id, 'mention')).map((id) => ({ recipient: id, type: 'mention', text: 'mentioned you in' }));
  for (const id of assignees) {
    if (!mentioned.includes(id) && id !== author && mayOpen(id) && wants(id, 'comment')) {
      rows.push({ recipient: id, type: 'comment', text: reply ? 'replied in' : 'commented on' });
    }
  }
  if (!rows.length) return { mentioned, notes: [] };
  const notes = await Notification.insertMany(rows.map((row) => ({ ...row, actor: user._id, board: board._id, card: card._id, quote: text })), { session });
  done.notes = [...(done.notes ?? []), ...notes.map((n) => n._id)];
  return { mentioned, notes }; // sent as notification:new once the change has committed
}

export const COMMENTS_FULL = `This card has reached its limit of ${MAX_COMMENTS_PER_CARD} comments.`;

// ---------- GET /api/cards/:id/comments ----------

/** The card's comments, oldest first, in the mock's shape. Viewers may read them on a shared board. */
export async function listComments(user, cardId) {
  const { card } = await cardWithBoard(user, cardId, { edit: false });
  // Never more than the limit enforced when comments are added (addComment), so nothing is left out.
  const comments = await Comment.find({ card: card._id }).sort({ createdAt: 1, _id: 1 }).limit(MAX_COMMENTS_PER_CARD);
  return comments.map((comment) => commentView(comment, card));
}

// ---------- POST /api/cards/:id/comments ----------

/**
 * Adds a comment by the signed-in person, with the id the client chose, notifies mentioned
 * people and the card's other assignees, logs "commented on TND-n" and raises the board version
 * by one. Resolves with `{ status, body }`, body `{ comment, mentioned, version }`, as the mock
 * answers.
 */
export async function createComment(user, cardId, { clientMutationId, payload, input }) {
  const hash = requestHash('POST', `/cards/${cardId}/comments`, payload);
  const card = typeof cardId === 'string' && DISPLAY_ID_PATTERN.test(cardId) ? await Card.findOne({ displayId: cardId }) : null;
  // A repeat whose card was deleted since gets its original answer, as a repeated delete does.
  if (!card) return repeatOfGone(user, { clientMutationId, hash, gone: CARD_GONE });
  const { board } = await boardAccess(user, String(card.board), { edit: true });
  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) return repeat;

  try {
    if (await Comment.exists({ clientId: input.id })) throw new HttpError(409, COMMENT_ID_TAKEN);

    const { result, events, notes } = await allOrNothing(async (session, done) => {
      // The board first, as for card writes: in a transaction, a card deleted at the same moment
      // queues behind or ahead of this, and is seen below.
      const version = await raiseBoardVersion(board, session);
      // The card's limit, counted after the version write: two comments at once conflict there.
      if (await Comment.countDocuments({ card: card._id }).session(session) >= MAX_COMMENTS_PER_CARD) throw new HttpError(409, COMMENTS_FULL);
      // board and workspace: for search (Phase 19), fixed for the comment's life.
      const [comment] = await Comment.create([{
        clientId: input.id, card: card._id, board: card.board, workspace: board.workspace, author: user._id, text: input.text, reply: input.reply,
      }], { session });
      done.comment = comment._id;
      // Checked after the insert: a card deleted at the same moment without a transaction either
      // removes this comment with it, or is seen here, so no comment outlives its card.
      const current = await Card.findOne({ _id: card._id, board: board._id }, { assignees: 1, displayId: 1 }).session(session);
      if (!current) throw new HttpError(404, CARD_GONE);
      const { mentioned, notes } = await mentionsAndNotes({
        user, board, card, text: input.text, reply: input.reply, assignees: current.assignees.map(String), session, done,
      });
      await logActivity({ user, board, card, texts: [`commented on ${card.displayId}`], session, done });
      const body = { comment: commentView(comment, card), mentioned, version };
      await completeMutation(record, { status: 200, body }, session);
      return { result: { status: 200, body }, events: [boardEvent({ board, user, clientMutationId, name: 'comment:created', version, comment: body.comment })], notes };
    }, async (done) => {
      // Only the comment this request created.
      if (done.comment) await Comment.deleteOne({ _id: done.comment });
    });
    // Committed, and the first time only (repeats return before this). The mock notifies first:
    // waited for, so notification:new always goes out before comment:created (it never throws).
    await publishNotifications(notes);
    publishBoard(board._id, events);
    await emailNotifications(notes); // mentions only; delivery runs in the background
    return result;
  } catch (error) {
    await releaseMutation(record);
    // The same id sent at the same moment by another request.
    if (isCommentIdClash(error)) throw new HttpError(409, COMMENT_ID_TAKEN);
    throw error;
  }
}

// ---------- PATCH /api/comments/:id ----------

/**
 * Replaces the text of the person's own comment and marks it edited, as the mock does (even when
 * the text is the same). Only people mentioned in the new text but not in the old one are
 * notified; nobody else, and no activity is logged. Raises the board version by one. Resolves
 * with `{ status, body }`, body `{ comment, mentioned, version }`.
 */
export async function updateComment(user, id, { clientMutationId, payload, text }) {
  const hash = requestHash('PATCH', `/comments/${id}`, payload);
  const comment = await findComment(id);
  if (!comment) return repeatOfGone(user, { clientMutationId, hash });
  const { card, board } = await commentForChange(user, comment);
  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) return repeat;

  try {
    const { result, events, notes } = await allOrNothing(async (session, done) => {
      const version = await raiseBoardVersion(board, session);
      // __v counts this comment's changes, so an undo can tell whether anyone changed it since.
      const before = await Comment.findOneAndUpdate(
        { _id: comment._id, author: user._id },
        { $set: { text, editedAt: new Date() }, $inc: { __v: 1 } },
        { returnDocument: 'before', runValidators: true, session },
      );
      if (!before) throw new HttpError(404, COMMENT_GONE);
      done.previous = { text: before.text, editedAt: before.editedAt };
      done.commentVersion = (before.__v ?? 0) + 1;
      // New mentions only: compared with the text as it was just before this change.
      const { mentioned, notes } = await mentionsAndNotes({ user, board, card, text, skip: before.text, session, done });
      const after = await Comment.findById(comment._id).session(session);
      if (!after) throw new HttpError(404, COMMENT_GONE);
      const body = { comment: commentView(after, card), mentioned, version };
      await completeMutation(record, { status: 200, body }, session);
      return { result: { status: 200, body }, events: [boardEvent({ board, user, clientMutationId, name: 'comment:updated', version, comment: body.comment })], notes };
    }, async (done) => {
      // Only if nobody has changed the comment since: a later edit is never overwritten.
      if (done.previous) await Comment.updateOne({ _id: comment._id, __v: done.commentVersion }, { $set: done.previous, $inc: { __v: -1 } });
    });
    await publishNotifications(notes); // first, as above
    publishBoard(board._id, events);
    await emailNotifications(notes);
    return result;
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}

// ---------- PUT /api/comments/:id/reactions ----------

/**
 * Adds or removes the signed-in person's reaction on any comment of a board they may edit
 * (owners, admins and members; anyone may react, not only the author). Not an edit: the text and
 * "edited" stay as they are, and nobody is notified. Raises the board version by one and sends
 * comment:updated, like an edit. Resolves with `{ status, body }`, body `{ comment, version }`.
 */
export async function reactToComment(user, id, { clientMutationId, payload, emoji, on }) {
  const hash = requestHash('PUT', `/comments/${id}/reactions`, payload);
  const comment = await findComment(id);
  if (!comment) return repeatOfGone(user, { clientMutationId, hash });
  const card = await Card.findById(comment.card);
  if (!card) throw new HttpError(404, COMMENT_GONE);
  const { board } = await boardAccess(user, String(card.board), { edit: true });
  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) return repeat;

  const mine = { emoji, user: user._id };
  try {
    const { result, events } = await allOrNothing(async (session, done) => {
      const version = await raiseBoardVersion(board, session);
      const before = await Comment.findOneAndUpdate(
        { _id: comment._id },
        on ? { $addToSet: { reactions: mine } } : { $pull: { reactions: mine } },
        { returnDocument: 'before', runValidators: true, session },
      );
      if (!before) throw new HttpError(404, COMMENT_GONE);
      const had = before.reactions.some((r) => r.emoji === emoji && String(r.user) === String(user._id));
      done.changed = had !== on;
      const after = await Comment.findById(comment._id).session(session);
      if (!after) throw new HttpError(404, COMMENT_GONE);
      const body = { comment: commentView(after, card), version };
      await completeMutation(record, { status: 200, body }, session);
      return { result: { status: 200, body }, events: [boardEvent({ board, user, clientMutationId, name: 'comment:updated', version, comment: body.comment })] };
    }, async (done) => {
      // Undo only what this request changed.
      if (done.changed) await Comment.updateOne({ _id: comment._id }, on ? { $pull: { reactions: mine } } : { $addToSet: { reactions: mine } });
    });
    publishBoard(board._id, events);
    return result;
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}

// ---------- DELETE /api/comments/:id ----------

/**
 * Deletes the person's own comment and raises the board version by one. As in the mock, no
 * activity is logged and the event carries the whole comment as it was. Resolves with
 * `{ status, body }`, body `{ version }`.
 */
export async function deleteComment(user, id, { clientMutationId, payload }) {
  const hash = requestHash('DELETE', `/comments/${id}`, payload);
  const comment = await findComment(id);
  if (!comment) return repeatOfGone(user, { clientMutationId, hash });
  const { card, board } = await commentForChange(user, comment);
  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) return repeat;

  try {
    const { result, events } = await allOrNothing(async (session, done) => {
      const version = await raiseBoardVersion(board, session);
      const removed = await Comment.findOneAndDelete({ _id: comment._id, author: user._id }, { session }).lean();
      if (!removed) throw new HttpError(404, COMMENT_GONE);
      done.comment = removed;
      const body = { version };
      await completeMutation(record, { status: 200, body }, session);
      return { result: { status: 200, body }, events: [boardEvent({ board, user, clientMutationId, name: 'comment:deleted', version, comment: commentView(removed, card) })] };
    }, async (done) => {
      // Put back exactly as it was, unless it exists again.
      if (done.comment) await putBack(Comment.collection, [done.comment]);
    });
    publishBoard(board._id, events);
    return result;
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}
