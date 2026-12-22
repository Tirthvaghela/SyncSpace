import mongoose from 'mongoose';
import { TOKEN_HASH_PATTERN } from './constants.js';

// One document per issued refresh token. Rotating marks the old one as replaced; using a
// replaced token again is reuse, and then the whole family is revoked.
const refreshTokenSessionSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  family: { type: String, required: true, match: /^[A-Za-z0-9_-]{16,64}$/ }, // all tokens descended from one sign-in
  tokenHash: { type: String, required: true, match: TOKEN_HASH_PATTERN, unique: true, select: false },
  replacedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'RefreshTokenSession', default: null },
  revokedAt: { type: Date, default: null },
  expiresAt: { type: Date, required: true },
  // When the sign-in began, copied to every token of the family (Phase 4 Settings: sessions show
  // their sign-in and last-active times only). Older tokens have none; see sessions.js.
  signedInAt: { type: Date, default: null },
  // When the person last did something in the app (src/services/auth/sessions.js, idle timeout):
  // set at sign-in, moved only by POST /api/auth/activity, copied to every token of the family.
  // Tokens from before it was recorded have none and fall back to createdAt.
  lastUserActivityAt: { type: Date, default: null },
}, { timestamps: true });

refreshTokenSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
refreshTokenSessionSchema.index({ family: 1 });
refreshTokenSessionSchema.index({ user: 1 }); // "sign out all sessions"

refreshTokenSessionSchema.methods.isUsable = function isUsable(now = new Date()) {
  return !this.replacedBy && !this.revokedAt && this.expiresAt > now;
};

export const RefreshTokenSession = mongoose.model('RefreshTokenSession', refreshTokenSessionSchema);
