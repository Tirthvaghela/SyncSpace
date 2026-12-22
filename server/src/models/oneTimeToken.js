import mongoose from 'mongoose';
import { TOKEN_HASH_PATTERN } from './constants.js';

// Email links. Delete the document when it is used, so each link works once.
export function oneTimeTokenSchema() {
  const schema = new mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    tokenHash: { type: String, required: true, match: TOKEN_HASH_PATTERN, unique: true, select: false },
    expiresAt: { type: Date, required: true },
  }, { timestamps: { createdAt: true, updatedAt: false } });
  schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  schema.methods.isUsable = function isUsable(now = new Date()) { return this.expiresAt > now; };
  return schema;
}
