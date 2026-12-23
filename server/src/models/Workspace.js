import mongoose from 'mongoose';
import { SLUG_PATTERN } from './constants.js';

const workspaceSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 60 },
  slug: { type: String, required: true, trim: true, lowercase: true, maxlength: 40, match: SLUG_PATTERN, unique: true },
  badge: { type: String, required: true, trim: true, uppercase: true, minlength: 1, maxlength: 2 },
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
}, { timestamps: true });

export const Workspace = mongoose.model('Workspace', workspaceSchema);
