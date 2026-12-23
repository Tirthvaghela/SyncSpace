import mongoose from 'mongoose';
import { DISPLAY_ID_PATTERN } from './constants.js';

const activityLogSchema = new mongoose.Schema({
  actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  board: { type: mongoose.Schema.Types.ObjectId, ref: 'Board', required: true },
  card: { type: mongoose.Schema.Types.ObjectId, ref: 'Card', default: null },
  // The card's display id ("TND-142") when the entry was written, kept so the entry still
  // names its card after the card is deleted. Entries written before this field have none;
  // views then look the id up from `card`.
  cardDisplayId: { type: String, match: DISPLAY_ID_PATTERN, default: null },
  text: { type: String, required: true, trim: true, maxlength: 300 },
}, { timestamps: { createdAt: true, updatedAt: false } });

activityLogSchema.index({ board: 1, createdAt: -1 });
activityLogSchema.index({ card: 1, createdAt: -1 });

export const ActivityLog = mongoose.model('ActivityLog', activityLogSchema);
