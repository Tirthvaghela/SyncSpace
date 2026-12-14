import mongoose from 'mongoose';
import { ROLES } from './constants.js';

const membershipSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', required: true },
  role: { type: String, required: true, enum: ROLES },
}, { timestamps: true });

membershipSchema.index({ user: 1, workspace: 1 }, { unique: true });
membershipSchema.index({ workspace: 1, role: 1 }); // members of a workspace, owners to notify

export const Membership = mongoose.model('Membership', membershipSchema);
