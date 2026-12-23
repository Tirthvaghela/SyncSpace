import mongoose from 'mongoose';

// One edit to a note's Yjs document (Phase N, approved by Mimansa), stored before the editor is
// told it was accepted, so a process that stops before the next fold loses nothing it
// acknowledged. Folded into Note.state and then removed (src/services/noteDocs.js). A note is
// loaded as its state plus every update still here, in insertion order; applying an update twice
// is harmless in Yjs.
export const MAX_NOTE_UPDATE = 512 * 1024;

const noteUpdateSchema = new mongoose.Schema({
  note: { type: mongoose.Schema.Types.ObjectId, ref: 'Note', required: true },
  update: { type: Buffer, required: true, validate: { validator: (v) => v.length > 0 && v.length <= MAX_NOTE_UPDATE, message: 'An update may be up to 512 KB.' } },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: { createdAt: true, updatedAt: false } });

noteUpdateSchema.index({ note: 1, _id: 1 }); // a note's pending updates, in order

export const NoteUpdate = mongoose.model('NoteUpdate', noteUpdateSchema);
