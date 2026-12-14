import { CLIENT_ID_PATTERN } from '../models/constants.js';
import { Counter, List } from '../models/index.js';
import { boardEvent, publishBoard } from '../realtime/publish.js';
import { HttpError } from '../utils/httpError.js';
import { boardAccess, listView } from './boardService.js';
import { allOrNothing, claimOrRepeat, raiseBoardVersion } from './cardService.js';
import { listCounterId } from './listPositions.js';
import { completeMutation, earlierMutation, releaseMutation, requestHash } from './mutationRecords.js';

export const LIST_ID_TAKEN = 'A list with this id already exists.';
export const LIST_GONE = 'This list does not exist or was removed.';
const STILL_SAVING = 'This change is still being saved. Try again in a moment.';

const isListIdClash = (error) => error?.code === 11000 && Boolean(error.keyPattern?.clientId);

/**
 * A position after every list of the board, archived ones included, as the mock places new
 * lists. One counter per board in the Counter collection only ever grows and always starts above
 * the board's highest position, so lists added at the same moment never share one. Taken
 * outside any transaction: a failed request leaves a gap, never a duplicate.
 */
export async function endOfBoard(board) {
  const last = await List.findOne({ board: board._id }, { position: 1 }).sort({ position: -1 });
  const floor = Math.max(0, Math.ceil(last?.position ?? 0));
  for (let attempt = 0; ; attempt += 1) {
    try {
      const counter = await Counter.collection.findOneAndUpdate(
        { _id: listCounterId(board._id) },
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
 * POST /api/boards/:id/lists. Adds a list at the end of the board, with the id the client
 * chose, not archived and with no stage (whatever its name), and raises the board version by
 * one. Resolves with `{ status, body }`, body `{ list, version }`, as the mock answers.
 */
export async function createList(user, boardId, { clientMutationId, payload, input }) {
  const { board } = await boardAccess(user, boardId, { edit: true });
  const hash = requestHash('POST', `/boards/${board._id}/lists`, payload);
  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) return repeat;

  try {
    if (await List.exists({ clientId: input.id })) throw new HttpError(409, LIST_ID_TAKEN);
    const position = await endOfBoard(board);

    const { result, events } = await allOrNothing(async (session, done) => {
      const [list] = await List.create([{ board: board._id, clientId: input.id, name: input.name, position, stage: null }], { session });
      done.list = list._id;
      const version = await raiseBoardVersion(board, session);
      const body = { list: listView(list), version };
      await completeMutation(record, { status: 200, body }, session);
      return { result: { status: 200, body }, events: [boardEvent({ board, user, clientMutationId, name: 'list:created', version, list: body.list })] };
    }, async (done) => {
      // Only the list this request created.
      if (done.list) await List.deleteOne({ _id: done.list, board: board._id });
    });
    publishBoard(board._id, events); // committed, and the first time: repeats return before this
    return result;
  } catch (error) {
    await releaseMutation(record);
    // The same id sent at the same moment by another request.
    if (isListIdClash(error)) throw new HttpError(409, LIST_ID_TAKEN);
    throw error;
  }
}

// ---------- PATCH /api/lists/:id ----------

// A list by the id the frontend has for it: the client's id for lists added in the app, the
// database id for template lists (boardService.js, listId). Client ids of the database-id shape
// are refused when lists are created, so a 24-hex id can only be a database id.
function findList(id) {
  if (typeof id !== 'string' || !CLIENT_ID_PATTERN.test(id)) return null;
  const ids = [{ clientId: id }];
  if (/^[a-f0-9]{24}$/.test(id)) ids.push({ _id: id });
  return List.findOne({ $or: ids });
}

/**
 * PATCH /api/lists/:id. Renames, archives or unarchives the list, as the mock does: an unknown
 * list is 404 "This list does not exist or was removed."; a list whose board is not in the
 * person's active workspace gets the board's 404, and Viewers 403 (boardAccess). Every
 * successful request raises the board version by one, an empty one included. Cards are never
 * touched: an archived list keeps its cards. Resolves with `{ status, body }`, body
 * `{ list, version }`.
 */
export async function updateList(user, id, { clientMutationId, payload, changes }) {
  const hash = requestHash('PATCH', `/lists/${id}`, payload);
  const list = await findList(id);
  if (!list) {
    // A repeat whose list has gone since (a template replaced the board's lists) still gets
    // its original answer, once access to the board is checked again, as the mock does.
    const earlier = await earlierMutation({ user, clientMutationId, hash, busy: STILL_SAVING });
    if (!earlier?.board) throw new HttpError(404, LIST_GONE);
    await boardAccess(user, String(earlier.board), { edit: true });
    return { status: earlier.status, body: earlier.body };
  }
  const { board } = await boardAccess(user, String(list.board), { edit: true });
  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) return repeat;

  try {
    const fields = Object.keys(changes);
    const { result, events } = await allOrNothing(async (session, done) => {
      // The board first, as for card moves: in a transaction, changes to one board queue here.
      const version = await raiseBoardVersion(board, session);
      if (fields.length) {
        // __v counts this list's changes, so an undo can tell whether anyone changed it since.
        const before = await List.findOneAndUpdate(
          { _id: list._id, board: board._id },
          { $set: changes, $inc: { __v: 1 } },
          { returnDocument: 'before', runValidators: true, session },
        );
        if (!before) throw new HttpError(404, LIST_GONE);
        done.previous = Object.fromEntries(fields.map((field) => [field, before[field]]));
        done.listVersion = (before.__v ?? 0) + 1;
      }
      const after = await List.findById(list._id).session(session);
      if (!after) throw new HttpError(404, LIST_GONE);
      const body = { list: listView(after), version };
      await completeMutation(record, { status: 200, body }, session);
      return { result: { status: 200, body }, events: [boardEvent({ board, user, clientMutationId, name: 'list:updated', version, list: body.list })] };
    }, async (done) => {
      // Only if nobody has changed the list since: a later write is never overwritten.
      if (done.previous) await List.updateOne({ _id: list._id, __v: done.listVersion }, { $set: done.previous, $inc: { __v: -1 } });
    });
    publishBoard(board._id, events); // committed, and the first time: repeats return before this
    return result;
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}
