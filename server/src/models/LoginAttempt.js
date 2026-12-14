import mongoose from 'mongoose';
import { EMAIL_PATTERN } from './constants.js';

// Failed log-ins per email address. The document expires with its window.
const loginAttemptSchema = new mongoose.Schema({
  email: { type: String, required: true, trim: true, lowercase: true, maxlength: 254, match: EMAIL_PATTERN, unique: true },
  failures: { type: Number, default: 0, min: 0, validate: Number.isInteger },
  lockedUntil: { type: Date, default: null },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });

loginAttemptSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

loginAttemptSchema.methods.isLocked = function isLocked(now = new Date()) {
  return Boolean(this.lockedUntil && this.lockedUntil > now);
};

export const LoginAttempt = mongoose.model('LoginAttempt', loginAttemptSchema);
