import mongoose from 'mongoose';
import { CLIENT_ID_PATTERN, LIST_STAGES } from './constants.js';

const listSchema = new mongoose.Schema({
  board: { type: mongoose.Schema.Types.ObjectId, ref: 'Board', required: true },
  // Lists added in the app get an id from the client (POST /boards/:id/lists sends `id`).
  // Lists made from a template have none.
  clientId: { type: String, match: CLIENT_ID_PATTERN },
  name: { type: String, required: true, trim: true, maxlength: 60 },
  position: { type: Number, required: true, validate: Number.isFinite },
  archived: { type: Boolean, default: false },
  stage: { type: String, enum: [...LIST_STAGES, null], default: null }, // drives "done", counts and Home progress
  collapsed: { type: Boolean, default: false }, // initial state only; each person's choice stays in their browser
}, { timestamps: true });

listSchema.index({ board: 1, position: 1 });
listSchema.index({ clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } });

export const List = mongoose.model('List', listSchema);
