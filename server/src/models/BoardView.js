import mongoose from 'mongoose';
import { BOARD_VIEWS, CLIENT_ID_PATTERN, PRIORITIES } from './constants.js';

// A saved board view ("My urgent cards"): a name, the view to open and the filters to apply.
// Personal (only its owner sees it) or shared with everyone who can open the board.
const boardViewSchema = new mongoose.Schema({
  // The frontend creates the id ("v_<uuid>") so a retried request is recognised.
  clientId: { type: String, required: true, match: CLIENT_ID_PATTERN, unique: true },
  board: { type: mongoose.Schema.Types.ObjectId, ref: 'Board', required: true, immutable: true },
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', required: true, immutable: true },
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
  name: { type: String, required: true, trim: true, maxlength: 40 },
  shared: { type: Boolean, default: false },
  view: { type: String, enum: BOARD_VIEWS, default: 'board' },
  filters: {
    users: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }], default: [] },
    priorities: { type: [{ type: String, enum: PRIORITIES }], default: [] },
    dueThisWeek: { type: Boolean, default: false },
  },
}, { timestamps: true });

boardViewSchema.index({ board: 1, shared: 1, createdAt: 1 });
boardViewSchema.index({ board: 1, owner: 1, createdAt: 1 });

export const BoardView = mongoose.model('BoardView', boardViewSchema);
