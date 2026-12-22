import * as Y from 'yjs';
import { MAX_NOTE_STATE, MAX_NOTE_TEXT, Note } from '../models/Note.js';
import { NoteSnapshot, SNAPSHOT_EVERY_MS, SNAPSHOTS_KEPT } from '../models/NoteSnapshot.js';
import { MAX_NOTE_UPDATE, NoteUpdate } from '../models/NoteUpdate.js';
import { HttpError } from '../utils/httpError.js';
import { logger } from '../utils/logger.js';
import { count } from '../utils/metrics.js';

// The live Yjs documents of open notes, and how they reach MongoDB (Phase N, Aadarsh).
//
// Durability: an edit is stored in NoteUpdate *before* it is applied and acknowledged, so a
// process that stops loses nothing it acknowledged; loading a note applies its state and then
// every update still stored. Folding: after a pause in editing (1 s, at most 5 s after the first
// change), the document is written to Note.state with the version it was read at; another writer
// (a second server instance) makes that write miss, and then its state is merged in (Yjs merges
// without loss) and the write tried again, so no writer overwrites another. Only the updates that
// were folded are then removed. Shutdown folds every open note (flushNotes).
// Clients keep their own edits too: on reconnect they send what the server lacks (Yjs sync), so
// even an edit refused by a crash before it was stored is sent again by its author.

export const FRAGMENT = 'default'; // the field TipTap's Collaboration extension edits
export const SAVE_AFTER_MS = 1000;
export const SAVE_AT_MOST_MS = 5000;
export const NOTE_GONE = 'This note does not exist or was removed.';
export const TOO_LARGE = 'This note is too large to change further.';

const open = new Map(); // noteId -> entry
const loading = new Map(); // noteId -> Promise<entry>
let broadcast = () => {};

/** How the realtime layer sends an update to a note's room: (noteId, update, exceptSocketId). */
export const useNoteBroadcast = (fn) => { broadcast = fn; };

// ---------- plain text ----------

const BLOCKS = new Set(['paragraph', 'heading', 'blockquote', 'codeBlock', 'listItem', 'bulletList', 'orderedList', 'taskItem', 'horizontalRule', 'hardBreak']);

function textOf(node, out) {
  if (node instanceof Y.XmlText) {
    for (const part of node.toDelta()) if (typeof part.insert === 'string') out.push(part.insert);
    return;
  }
  const children = node.toArray();
  for (const child of children) textOf(child, out);
  if (node instanceof Y.XmlElement && BLOCKS.has(node.nodeName)) out.push(' ');
}

/** The plain text of a note's document: words only, blocks separated, at most 20,000 characters. */
export function noteText(doc) {
  const out = [];
  textOf(doc.getXmlFragment(FRAGMENT), out);
  const text = out.join('').replace(/\s+/g, ' ').trim();
  if (text.length <= MAX_NOTE_TEXT) return text;
  const cut = text.slice(0, MAX_NOTE_TEXT);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

// ---------- loading ----------

// Stored bytes as a Uint8Array: a Node Buffer as it is (never its .buffer, which may be a larger
// shared pool), or the bytes of a BSON Binary (lean reads).
export function bytesOf(value) {
  if (!value) return null;
  if (value instanceof Uint8Array) return value;
  if (value.buffer instanceof Uint8Array) return value.buffer;
  return null;
}

async function load(noteId) {
  const note = await Note.findById(noteId, { state: 1, version: 1, workspace: 1, board: 1, title: 1 }).lean();
  if (!note) throw new HttpError(404, NOTE_GONE);
  const doc = new Y.Doc({ gc: true });
  const state = bytesOf(note.state);
  if (state) Y.applyUpdate(doc, state);
  const updates = await NoteUpdate.find({ note: noteId }, { update: 1 }).sort({ _id: 1 }).lean();
  for (const u of updates) Y.applyUpdate(doc, bytesOf(u.update));
  const latest = await NoteSnapshot.findOne({ note: noteId }, { createdAt: 1, text: 1 }).sort({ createdAt: -1 }).lean();
  return {
    noteId: String(noteId), doc, version: note.version, workspace: note.workspace, board: note.board,
    sockets: new Set(), pending: new Set(updates.map((u) => String(u._id))), dirty: updates.length > 0,
    timer: null, firstDirtyAt: updates.length ? Date.now() : null, saving: Promise.resolve(), lastEditor: null,
    lastSnapshotAt: latest?.createdAt?.getTime() ?? 0, lastSnapshotText: latest?.text ?? null, deleted: false,
    // Size so far, for the 5 MB limit without encoding the document on every keystroke; made
    // exact again at every fold.
    size: (state?.length ?? 0) + updates.reduce((sum, u) => sum + bytesOf(u.update).length, 0),
  };
}

/** The open document of a note, loaded once however many callers ask at the same time. */
export async function openDoc(noteId) {
  const id = String(noteId);
  if (open.has(id)) return open.get(id);
  if (!loading.has(id)) {
    loading.set(id, load(id).then((entry) => { open.set(id, entry); return entry; }).finally(() => loading.delete(id)));
  }
  return loading.get(id);
}

/** The entry of an open note, or undefined. */
export const openEntry = (noteId) => open.get(String(noteId));

// ---------- edits ----------

function schedule(entry) {
  clearTimeout(entry.timer);
  const waited = Date.now() - (entry.firstDirtyAt ?? Date.now());
  entry.timer = setTimeout(() => { saveDoc(entry).catch(() => {}); }, Math.max(0, Math.min(SAVE_AFTER_MS, SAVE_AT_MOST_MS - waited)));
  entry.timer.unref?.();
}

/**
 * Stores an edit from `userId`, then applies it and sends it to the note's other sockets.
 * Resolves once it is stored (the caller then acknowledges it). Throws an HttpError for a
 * malformed or too large update, or a note that is gone.
 */
export async function acceptUpdate(entry, update, userId, exceptSocketId = null) {
  const bytes = update instanceof Uint8Array ? update : null;
  if (!bytes || !bytes.length || bytes.length > MAX_NOTE_UPDATE) throw new HttpError(400, 'This change could not be read.');
  try {
    Y.decodeUpdate(bytes); // refuses a malformed update before anything is stored
  } catch {
    throw new HttpError(400, 'This change could not be read.');
  }
  if (entry.deleted) throw new HttpError(404, NOTE_GONE);
  if (entry.size + bytes.length > MAX_NOTE_STATE) throw new HttpError(413, TOO_LARGE);
  const stored = await NoteUpdate.create({ note: entry.noteId, update: Buffer.from(bytes), user: userId });
  if (entry.deleted) {
    await NoteUpdate.deleteOne({ _id: stored._id }).catch(() => {});
    throw new HttpError(404, NOTE_GONE);
  }
  Y.applyUpdate(entry.doc, bytes, 'client');
  entry.size += bytes.length;
  entry.pending.add(String(stored._id));
  entry.lastEditor = userId;
  if (!entry.dirty) entry.firstDirtyAt = Date.now();
  entry.dirty = true;
  schedule(entry);
  broadcast(entry.noteId, bytes, exceptSocketId);
  return stored._id;
}

// ---------- folding into Note.state ----------

async function snapshotIfDue(entry, { title, text, state, reason = 'auto', force = false }) {
  const now = Date.now();
  if (!force && (now - entry.lastSnapshotAt < SNAPSHOT_EVERY_MS || text === entry.lastSnapshotText)) return;
  await NoteSnapshot.create({ note: entry.noteId, workspace: entry.workspace, board: entry.board, title, state, text, createdBy: entry.lastEditor, reason });
  entry.lastSnapshotAt = now;
  entry.lastSnapshotText = text;
  const old = await NoteSnapshot.find({ note: entry.noteId }, { _id: 1 }).sort({ createdAt: -1, _id: -1 }).skip(SNAPSHOTS_KEPT).lean();
  if (old.length) await NoteSnapshot.deleteMany({ _id: { $in: old.map((s) => s._id) } });
}

async function foldOnce(entry) {
  if (!entry.dirty || entry.deleted) return;
  clearTimeout(entry.timer);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const folded = [...entry.pending];
    const state = Buffer.from(Y.encodeStateAsUpdate(entry.doc));
    const text = noteText(entry.doc);
    entry.dirty = false;
    const saved = await Note.findOneAndUpdate(
      { _id: entry.noteId, version: entry.version },
      { $set: { state, text, ...(entry.lastEditor && { updatedBy: entry.lastEditor }) }, $inc: { version: 1 } },
      { returnDocument: 'after', projection: { title: 1, version: 1 } },
    ).lean();
    if (saved) {
      entry.version = saved.version;
      entry.size = state.length;
      for (const id of folded) entry.pending.delete(id);
      if (folded.length) await NoteUpdate.deleteMany({ _id: { $in: folded } });
      entry.firstDirtyAt = entry.dirty ? Date.now() : null;
      await snapshotIfDue(entry, { title: saved.title, text, state }).catch((error) => {
        count('notes.snapshot_failures');
        logger.error('notes.snapshot_failed', `Could not save a note snapshot (${entry.noteId}): ${error.message}`, { noteId: entry.noteId, error });
      });
      if (entry.dirty) schedule(entry);
      return;
    }
    // Missed: the note is gone, or another writer folded first. Merge its state and stored
    // updates (applying what is already here again changes nothing), then try again.
    const current = await Note.findById(entry.noteId, { state: 1, version: 1 }).lean();
    if (!current) { entry.deleted = true; return; }
    const theirs = bytesOf(current.state);
    if (theirs) Y.applyUpdate(entry.doc, theirs);
    for (const u of await NoteUpdate.find({ note: entry.noteId }).sort({ _id: 1 }).lean()) {
      Y.applyUpdate(entry.doc, bytesOf(u.update));
      entry.pending.add(String(u._id));
    }
    entry.version = current.version;
    entry.dirty = true;
  }
  throw new Error('the note kept changing under this write');
}

/** Folds the note's stored edits into Note.state now (one fold at a time per note). */
export function saveDoc(entry) {
  entry.saving = entry.saving.then(() => foldOnce(entry)).catch((error) => {
    entry.dirty = true;
    count('notes.save_failures');
    logger.error('notes.save_failed', `Could not save a note (${entry.noteId}): ${error.message}`);
    schedule(entry);
  });
  return entry.saving;
}

/** A socket stopped editing; the last one out folds the note and closes it. */
export async function releaseDoc(noteId, socketId) {
  const entry = open.get(String(noteId));
  if (!entry) return;
  entry.sockets.delete(socketId);
  if (entry.sockets.size) return;
  await saveDoc(entry);
  if (!entry.sockets.size && !entry.dirty) {
    clearTimeout(entry.timer);
    open.delete(entry.noteId);
  }
}

/** The note was deleted: stop folding and forget it. */
export function forgetDoc(noteId) {
  const entry = open.get(String(noteId));
  if (!entry) return;
  entry.deleted = true;
  clearTimeout(entry.timer);
  open.delete(entry.noteId);
}

/** Folds every open note (on shutdown). Resolves when all are written. */
export async function flushNotes() {
  await Promise.all([...open.values()].map((entry) => saveDoc(entry)));
}

// ---------- restore ----------

/**
 * Replaces the note's content with a snapshot's, as one more edit (stored, applied and sent like
 * any other, so open editors follow), after taking a snapshot of the content it replaces.
 */
export async function restoreDoc(noteId, snapshot, userId) {
  const entry = await openDoc(noteId);
  const title = (await Note.findById(noteId, { title: 1 }).lean())?.title ?? snapshot.title;
  await snapshotIfDue(entry, { title, text: noteText(entry.doc), state: Buffer.from(Y.encodeStateAsUpdate(entry.doc)), reason: 'restore', force: true });
  const source = new Y.Doc();
  Y.applyUpdate(source, bytesOf(snapshot.state));
  // Computed on a copy, so the live document only changes through acceptUpdate (stored first).
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(entry.doc));
  const before = Y.encodeStateVector(copy);
  copy.transact(() => {
    const target = copy.getXmlFragment(FRAGMENT);
    target.delete(0, target.length);
    target.insert(0, source.getXmlFragment(FRAGMENT).toArray().map((node) => node.clone()));
  });
  await acceptUpdate(entry, Y.encodeStateAsUpdate(copy, before), userId);
  await saveDoc(entry);
  return entry;
}

/** Test support: every open note, closed without saving. */
export function resetNoteDocs() {
  for (const entry of open.values()) clearTimeout(entry.timer);
  open.clear();
  loading.clear();
}
