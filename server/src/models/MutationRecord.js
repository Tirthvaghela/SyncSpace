import mongoose from 'mongoose';
import { CLIENT_ID_PATTERN, TOKEN_HASH_PATTERN } from './constants.js';

// TODO(question): how long to remember repeats is open decision 2 in README.md.
export const MUTATION_RECORD_TTL_MS = 24 * 60 * 60 * 1000;

// The first successful result of a write, so a repeat with the same clientMutationId can be
// answered without doing the work again.
const mutationRecordSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  clientMutationId: { type: String, required: true, match: CLIENT_ID_PATTERN },
  requestHash: { type: String, required: true, match: TOKEN_HASH_PATTERN }, // method, path and body, to refuse reuse
  board: { type: mongoose.Schema.Types.ObjectId, ref: 'Board', default: null }, // access is checked again on repeat
  status: { type: Number, required: true, min: 200, max: 299, validate: Number.isInteger },
  body: { type: mongoose.Schema.Types.Mixed, default: null },
  expiresAt: { type: Date, required: true, default: () => new Date(Date.now() + MUTATION_RECORD_TTL_MS) },
}, { timestamps: { createdAt: true, updatedAt: false }, minimize: false });

mutationRecordSchema.index({ user: 1, clientMutationId: 1 }, { unique: true });
mutationRecordSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const MutationRecord = mongoose.model('MutationRecord', mutationRecordSchema);
