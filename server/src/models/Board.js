import mongoose from 'mongoose';
import { isCalendarDate } from './constants.js';

const date = { type: String, default: null, validate: { validator: isCalendarDate, message: '{PATH} must be a date like 2026-12-01' } };

const boardSchema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', required: true },
  name: { type: String, required: true, trim: true, maxlength: 80 },
  startDate: date,
  endDate: date,
  // Raised by exactly one for every event sent to the board's room. Use $inc, never set it.
  version: { type: Number, default: 1, min: 1, validate: Number.isInteger },
  // Workspace Viewers who may open this board. Owners, Admins and Members can open every
  // board; their roles stay in Membership only.
  viewers: {
    type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
    default: [],
    validate: { validator: (ids) => new Set(ids.map(String)).size === ids.length, message: 'viewers must not repeat' },
  },
}, { timestamps: true });

boardSchema.path('endDate').validate(function endAfterStart(end) {
  return !end || !this.startDate || end >= this.startDate;
}, 'endDate must not be before startDate');

boardSchema.index({ workspace: 1, viewers: 1 }); // boards a Viewer may open
boardSchema.index({ workspace: 1, createdAt: 1 });

export const Board = mongoose.model('Board', boardSchema);
