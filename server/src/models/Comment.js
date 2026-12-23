import mongoose from 'mongoose';
import { CLIENT_ID_PATTERN, REACTIONS } from './constants.js';

const commentSchema = new mongoose.Schema({
  // The frontend creates the id ("c_<uuid>") so a retried request is recognised.
  clientId: { type: String, required: true, match: CLIENT_ID_PATTERN, unique: true },
  card: { type: mongoose.Schema.Types.ObjectId, ref: 'Card', required: true },
  // Search (Phase 19, approved by Mimansa): the card's board and its workspace, so comment
  // search is scoped in the index. Cards never change board, so these never go stale. Optional
  // for now: filled by createComment and by the backfill (src/jobs/backfillSearchFields.js).
  board: { type: mongoose.Schema.Types.ObjectId, ref: 'Board', immutable: true },
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', immutable: true },
  author: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  text: { type: String, required: true, trim: true, maxlength: 4000 },
  reply: { type: Boolean, default: false }, // shown indented; the frontend sends this
  replyTo: { type: mongoose.Schema.Types.ObjectId, ref: 'Comment', default: null }, // not sent by the frontend yet
  editedAt: { type: Date, default: null },
  // One entry per person and emoji. Reacting is not an edit: editedAt stays as it is.
  reactions: {
    type: [{ _id: false, emoji: { type: String, enum: REACTIONS, required: true }, user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true } }],
    default: [],
  },
}, { timestamps: true });

commentSchema.virtual('edited').get(function edited() { return Boolean(this.editedAt); });
commentSchema.index({ card: 1, createdAt: 1 });
commentSchema.index(
  { workspace: 1, text: 'text' },
  { name: 'comment_search', default_language: 'english', language_override: '_searchLanguage' },
);

export const Comment = mongoose.model('Comment', commentSchema);
