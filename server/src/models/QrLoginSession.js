import mongoose from 'mongoose';
import { TOKEN_HASH_PATTERN } from './constants.js';

// One QR sign-in attempt (src/services/auth/qrLogin.js). A browser that is not signed in asks for
// one and shows its QR code; a signed-in, verified person scans it on another device, checks which
// browser is asking, picks the matching number and approves; only then can that browser, proving
// it is the one that asked, turn it into a normal sign-in, once.
//
// Two secrets, both stored only as SHA-256 hashes:
// - `tokenHash`: the token in the QR code. It lets a signed-in person look at and approve this
//   attempt, never sign in.
// - `secretHash`: known only to the browser that asked (never in the QR code). It is the only way
//   to wait for the answer and to collect the sign-in.
//
// In MongoDB, not in memory, so every instance sees the same attempt whether Redis is up or not.
// Expired documents are deleted by the TTL index; every query also checks `expiresAt` itself,
// because the TTL monitor runs only about once a minute.
export const QR_STATUSES = Object.freeze(['waiting', 'scanned', 'approved', 'consumed', 'denied']);

const qrLoginSessionSchema = new mongoose.Schema({
  tokenHash: { type: String, required: true, match: TOKEN_HASH_PATTERN, unique: true, select: false },
  secretHash: { type: String, required: true, match: TOKEN_HASH_PATTERN, unique: true, select: false },
  status: { type: String, enum: QR_STATUSES, default: 'waiting' },
  // Shown on the asking browser; the approver must pick it among `choices` (number matching).
  matchCode: { type: Number, required: true, min: 10, max: 99, select: false },
  choices: { type: [Number], default: undefined, select: false },
  wrongAttempts: { type: Number, default: 0 },
  // The asking browser, as the approving device is shown it. Never a token or account data.
  requester: {
    userAgent: { type: String, default: '', maxlength: 300 },
    ip: { type: String, default: '', maxlength: 64 },
  },
  scannedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  scannedAt: { type: Date, default: null },
  approvedAt: { type: Date, default: null },
  consumedAt: { type: Date, default: null },
  expiresAt: { type: Date, required: true },
}, { timestamps: { createdAt: true, updatedAt: false } });

qrLoginSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const QrLoginSession = mongoose.model('QrLoginSession', qrLoginSessionSchema);
