import mongoose from 'mongoose';
import { EMAIL_PATTERN, INVITABLE_ROLES, INVITATION_STATUSES, TOKEN_HASH_PATTERN } from './constants.js';

const invitationSchema = new mongoose.Schema({
  tokenHash: { type: String, required: true, match: TOKEN_HASH_PATTERN, unique: true, select: false },
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', required: true },
  inviter: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  email: { type: String, required: true, trim: true, lowercase: true, maxlength: 254, match: EMAIL_PATTERN },
  role: { type: String, required: true, enum: INVITABLE_ROLES },
  status: { type: String, required: true, enum: INVITATION_STATUSES, default: 'pending' },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });

// MongoDB removes expired invitations within about a minute; until then isUsable() decides.
invitationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
invitationSchema.index({ workspace: 1, status: 1 }); // pending invitations on the Members screen
invitationSchema.index({ email: 1, status: 1 });
// At most one pending invitation per workspace and address, even when two requests arrive at
// once. Accepted, declined and revoked invitations are not limited, so a person can be invited
// again later.
invitationSchema.index({ workspace: 1, email: 1 }, { unique: true, partialFilterExpression: { status: 'pending' } });

invitationSchema.methods.isUsable = function isUsable(now = new Date()) {
  return this.status === 'pending' && this.expiresAt > now;
};

export const Invitation = mongoose.model('Invitation', invitationSchema);
