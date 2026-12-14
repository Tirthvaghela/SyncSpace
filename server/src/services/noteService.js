import { Note, NoteSnapshot, NoteUpdate } from '../models/index.js';
import { HttpError } from '../utils/httpError.js';
import { boardAccess, EDITORS, visibleBoardIds, workspaceAccess } from './boardService.js';
import { claimOrRepeat } from './cardService.js';
import { completeMutation, releaseMutation, requestHash } from './mutationRecords.js';
import { forgetDoc, NOTE_GONE, openEntry, restoreDoc } from './noteDocs.js';

// The notes REST API (contract agreed with Priyanka; Tirth). A note follows its board: whoever
// may open the board may read its notes (a Viewer: boards shared with them), owners, admins and
// members edit them, and the note's creator, owners and admins delete them. Every check uses
// boardAccess, so the active workspace, membership and sharing are read afresh each time. The
// content itself is edited live through /notes (src/realtime/notes.js).

const EXCERPT = 160;
const OBJECT_ID = /^[a-f0-9]{24}$/;
const NO_PERMISSION = "You don't have permission to do that.";
const SNAPSHOT_GONE = 'This version of the note no longer exists.';
const MAX_LISTED = 200;
let onDeleted = () => {};

/** How the realtime layer hears that a note was deleted, to close its room. */
export const useNoteDeleted = (fn) => { onDeleted = fn; };

const mayDelete = (note, { role, userId }) => ['owner', 'admin'].includes(role) || (EDITORS.includes(role) && String(note.createdBy) === String(userId));

export const noteView = (note, { role, userId }) => ({
  id: String(note._id),
  boardId: String(note.board),
  title: note.title,
  excerpt: (note.text ?? '').slice(0, EXCERPT),
  createdBy: String(note.createdBy),
  updatedBy: note.updatedBy ? String(note.updatedBy) : null,
  createdAt: note.createdAt.toISOString(),
  updatedAt: note.updatedAt.toISOString(),
  canEdit: EDITORS.includes(role),
  canDelete: mayDelete(note, { role, userId }),
});

/**
 * The note `id` if this person may open its board now: `{ note, board, role, workspaceId }`.
 * Unknown, malformed, or on a board outside the active workspace: 404. A Viewer on a board not
 * shared with them, or a reader asking to edit: 403.
 */
export async function noteAccess(user, id, { edit = false } = {}) {
  const note = typeof id === 'string' && OBJECT_ID.test(id) ? await Note.findById(id, { state: 0 }) : null;
  if (!note) throw new HttpError(404, NOTE_GONE);
  try {
    return { note, ...await boardAccess(user, String(note.board), { edit }) };
  } catch (error) {
    throw error.status === 404 ? new HttpError(404, NOTE_GONE) : error;
  }
}

/** GET /api/notes?boardId=: `{ notes }`, newest first, on boards this person may open. */
export async function listNotes(user, { boardId }) {
  const { workspaceId, role } = await workspaceAccess(user);
  let boards = await visibleBoardIds(user);
  if (boardId) {
    if (!boards.some((b) => String(b) === boardId)) throw new HttpError(404, 'This board does not exist or was removed.');
    boards = boards.filter((b) => String(b) === boardId);
  }
  const notes = boards.length
    ? await Note.find({ workspace: workspaceId, board: { $in: boards } }, { state: 0 }).sort({ updatedAt: -1, _id: -1 }).limit(MAX_LISTED).lean()
    : [];
  return { notes: notes.map((n) => noteView(n, { role, userId: user._id })) };
}

/** GET /api/notes/:id: `{ note }`. */
export async function getNote(user, id) {
  const { note, role } = await noteAccess(user, id);
  return { note: noteView(note, { role, userId: user._id }) };
}

/** POST /api/notes: 201 `{ note }`; repeat-safe by clientMutationId. */
export async function createNote(user, { clientMutationId, payload, input }) {
  const { board, role } = await boardAccess(user, input.boardId, { edit: true });
  const hash = requestHash('POST', '/notes', payload);
  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) return repeat;
  try {
    const note = await Note.create({ workspace: board.workspace, board: board._id, title: input.title, createdBy: user._id, updatedBy: user._id });
    const body = { note: noteView(note, { role, userId: user._id }) };
    await completeMutation(record, { status: 201, body });
    return { status: 201, body };
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}

/** PATCH /api/notes/:id: renames it; `{ note }`. */
export async function renameNote(user, id, { clientMutationId, payload, title }) {
  const { note, board, role } = await noteAccess(user, id, { edit: true });
  const hash = requestHash('PATCH', `/notes/${note._id}`, payload);
  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) return repeat;
  try {
    const renamed = await Note.findOneAndUpdate({ _id: note._id }, { $set: { title, updatedBy: user._id } }, { returnDocument: 'after', projection: { state: 0 } });
    if (!renamed) throw new HttpError(404, NOTE_GONE);
    const body = { note: noteView(renamed, { role, userId: user._id }) };
    await completeMutation(record, { status: 200, body });
    return { status: 200, body };
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}

/** DELETE /api/notes/:id: removes the note, its stored edits and its history; `{ note: { id } }`. */
export async function deleteNote(user, id, { clientMutationId, payload }) {
  const { note, board, role } = await noteAccess(user, id, { edit: true });
  if (!mayDelete(note, { role, userId: user._id })) throw new HttpError(403, NO_PERMISSION);
  const hash = requestHash('DELETE', `/notes/${note._id}`, payload);
  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) return repeat;
  try {
    const entry = openEntry(note._id);
    if (entry) entry.deleted = true; // no edit is stored or folded from here on
    const { deletedCount } = await Note.deleteOne({ _id: note._id });
    if (!deletedCount) throw new HttpError(404, NOTE_GONE);
    forgetDoc(note._id);
    await Promise.all([NoteUpdate.deleteMany({ note: note._id }), NoteSnapshot.deleteMany({ note: note._id })]);
    const body = { note: { id: String(note._id) } };
    await completeMutation(record, { status: 200, body });
    onDeleted(String(note._id));
    return { status: 200, body };
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}

/** GET /api/notes/:id/history: `{ snapshots }`, newest first, without their content. */
export async function noteHistory(user, id) {
  const { note } = await noteAccess(user, id);
  const snapshots = await NoteSnapshot.find({ note: note._id }, { state: 0 }).sort({ createdAt: -1, _id: -1 }).lean();
  return {
    snapshots: snapshots.map((s) => ({
      id: String(s._id), title: s.title, excerpt: (s.text ?? '').slice(0, EXCERPT), createdAt: s.createdAt.toISOString(),
      createdBy: s.createdBy ? String(s.createdBy) : null, reason: s.reason,
    })),
  };
}

/** POST /api/notes/:id/history/:snapshotId/restore: the snapshot's content becomes the note's. */
export async function restoreNote(user, id, snapshotId, { clientMutationId, payload }) {
  const { note, board, role } = await noteAccess(user, id, { edit: true });
  const snapshot = typeof snapshotId === 'string' && OBJECT_ID.test(snapshotId)
    ? await NoteSnapshot.findOne({ _id: snapshotId, note: note._id }) : null;
  if (!snapshot) throw new HttpError(404, SNAPSHOT_GONE);
  const hash = requestHash('POST', `/notes/${note._id}/history/${snapshot._id}/restore`, payload);
  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) return repeat;
  try {
    await restoreDoc(note._id, snapshot, user._id);
    const restored = await Note.findById(note._id, { state: 0 });
    if (!restored) throw new HttpError(404, NOTE_GONE);
    const body = { note: noteView(restored, { role, userId: user._id }) };
    await completeMutation(record, { status: 200, body });
    return { status: 200, body };
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}
