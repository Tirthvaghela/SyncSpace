import mongoose from 'mongoose';
import { EMAIL_PATTERN, MEMBER_COLORS } from './constants.js';

// bcrypt or Argon2 output. Anything else is refused, so a plain password cannot be saved.
const PASSWORD_HASH_PATTERN = /^\$(2[aby]|argon2(id|i|d))\$/;
const channel = (email) => ({ inApp: { type: Boolean, default: true }, email: { type: Boolean, default: email } });

const userSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  firstName: { type: String, required: true, trim: true, maxlength: 40 },
  initials: { type: String, required: true, trim: true, uppercase: true, minlength: 1, maxlength: 3 },
  email: { type: String, required: true, trim: true, lowercase: true, maxlength: 254, match: EMAIL_PATTERN, unique: true },
  passwordHash: {
    type: String, required: true, select: false, minlength: 50, maxlength: 255,
    validate: { validator: (v) => PASSWORD_HASH_PATTERN.test(v), message: 'passwordHash must be a bcrypt or Argon2 hash' },
  },
  verified: { type: Boolean, default: false },
  // Until when the newest verification link works; set just before each link is made. The clean-up
  // of old unverified accounts keeps an account while this is in the future
  // (src/services/auth/staleAccounts.js, authService.js emailVerification).
  verificationLinkUntil: { type: Date, default: null },
  color: { type: String, required: true, enum: MEMBER_COLORS },
  activeWorkspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', default: null },
  // Defaults match the frontend's preferences screen.
  notificationPreferences: {
    mention: channel(true), assignment: channel(true), due: channel(false), comment: channel(false), role: channel(true),
  },
}, { timestamps: true });

export const User = mongoose.model('User', userSchema);
