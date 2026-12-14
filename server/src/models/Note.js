import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;

// A live note (Phase N, model approved by Mimansa). It belongs to one board, so it follows the
// board's permissions: owners, admins and members edit; a Viewer reads notes of boards shared
// with them. Boards never change workspace, and a note never changes board.
//
// The content is a Yjs document (`state`, Y.encodeStateAsUpdate), edited live through the
// /notes Socket.io namespace (src/realtime/notes.js). Edits are first stored one by one in
// NoteUpdate, so none is lost once acknowledged, then folded into `state` here. `version` rises
// with every fold, so two writers never overwrite each other (each write names the version it
// read). `text` is the plain text, for the list's excerpt and for search.
export const MAX_NOTE_STATE = 5 * 1024 * 1024;
export const MAX_NOTE_TEXT = 20_000;
export const MAX_NOTE_TITLE = 120;

const noteSchema = new mongoose.Schema({
  workspace: { type: ObjectId, ref: 'Workspace', required: true, immutable: true },
  board: { type: ObjectId, ref: 'Board', required: true, immutable: true },
  title: { type: String, required: true, trim: true, minlength: 1, maxlength: MAX_NOTE_TITLE },
  state: { type: Buffer, default: null, validate: { validator: (v) => v == null || v.length <= MAX_NOTE_STATE, message: 'A note may hold up to 5 MB.' } },
  text: { type: String, default: '', maxlength: MAX_NOTE_TEXT },
  createdBy: { type: ObjectId, ref: 'User', required: true, immutable: true },
  updatedBy: { type: ObjectId, ref: 'User', default: null },
  version: { type: Number, default: 0, min: 0, validate: Number.isInteger },
}, { timestamps: true });

noteSchema.index({ workspace: 1, board: 1, updatedAt: -1 }); // the notes of visible boards, newest first
// Search (Phase 20, approved by Mimansa), as card_search: workspace first (a text query must match
// it exactly), then the title and the plain text, never the document state. `_searchLanguage` is a
// field no note has, so no document can switch the stemming language. Created in production by
// src/jobs/createSearchIndexes.js, not left to the server's start.
noteSchema.index(
  { workspace: 1, title: 'text', text: 'text' },
  { name: 'note_search', weights: { title: 10, text: 1 }, default_language: 'english', language_override: '_searchLanguage' },
);

export const Note = mongoose.model('Note', noteSchema);
