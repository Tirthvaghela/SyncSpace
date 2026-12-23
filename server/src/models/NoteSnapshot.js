import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;

// A saved version of a note (Phase N, approved by Mimansa), for its history and restore.
// Retention: at most one every 10 minutes while the note is being edited, plus one just before a
// restore; the latest 50 per note are kept (src/services/noteDocs.js). Deleted with the note.
export const SNAPSHOT_EVERY_MS = 10 * 60 * 1000;
export const SNAPSHOTS_KEPT = 50;

const noteSnapshotSchema = new mongoose.Schema({
  note: { type: ObjectId, ref: 'Note', required: true },
  workspace: { type: ObjectId, ref: 'Workspace', required: true },
  board: { type: ObjectId, ref: 'Board', required: true },
  title: { type: String, required: true },
  state: { type: Buffer, required: true },
  text: { type: String, default: '' },
  createdBy: { type: ObjectId, ref: 'User', default: null }, // who last edited before it was taken
  reason: { type: String, enum: ['auto', 'restore'], default: 'auto' },
}, { timestamps: { createdAt: true, updatedAt: false } });

noteSnapshotSchema.index({ note: 1, createdAt: -1 }); // a note's history, newest first

export const NoteSnapshot = mongoose.model('NoteSnapshot', noteSnapshotSchema);
