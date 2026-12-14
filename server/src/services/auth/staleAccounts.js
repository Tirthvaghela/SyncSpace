import {
  ActivityLog, Attachment, Board, Card, Comment, DueReminder, Invitation, Membership, MutationRecord, Note, NoteSnapshot,
  NoteUpdate, Notification, PasswordResetToken, RefreshTokenSession, User, VerificationToken, Workspace,
} from '../../models/index.js';
import { logger } from '../../utils/logger.js';

// Accounts that were never verified are removed (security review, Phase 3), so abandoned sign-ups,
// and accounts someone made with another person's address, don't stay forever:
// - never a verified account;
// - never before it is 7 days old;
// - from 7 days, once no verification link of it still works;
// - from 30 days, even if one does;
// - never an account without a valid creation time (its age is unknown).
export const UNVERIFIED_ACCOUNT_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const UNVERIFIED_ACCOUNT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const BATCH = 100;
const MAX_BATCHES = 10; // at most 1,000 accounts a run; the next run continues

// Data that is the account's own, removed with it: its links, its sign-ins, notifications and
// reminders addressed to it, and its recorded write results.
const PRIVATE = [
  [VerificationToken, 'user'], [PasswordResetToken, 'user'], [RefreshTokenSession, 'user'],
  [Notification, 'recipient'], [DueReminder, 'recipient'], [MutationRecord, 'user'],
];
// Shared workspace data that names a person. An unverified account can't create any of it: every
// route that would requires a verified account, and Membership also comes only from verified
// actions. Should one have some anyway (data changed by hand, say), it is left alone, account and
// all, and reported: deleting the account would leave these pointing at nobody.
const SHARED = [
  [Membership, 'user'], [Workspace, 'owner'], [Board, 'viewers'], [Card, 'assignees'], [Comment, 'author'],
  [ActivityLog, 'actor'], [Invitation, 'inviter'], [Note, 'createdBy'], [Note, 'updatedBy'], [NoteSnapshot, 'createdBy'],
  [NoteUpdate, 'user'], [Notification, 'actor'], [Attachment, 'uploadedBy'],
];

const createdBy = (cutoff) => ({ $type: 'date', $lte: cutoff });

/**
 * The rule as one condition on the user document. `verificationLinkUntil` is set, in one update
 * that requires `verified: false`, just before each verification link is made
 * (authService.js emailVerification), so a delete with this condition and a new link can never
 * both happen: whichever reaches the document first wins.
 */
function eligible({ now, minCutoff, maxCutoff }) {
  return {
    verified: false,
    $or: [
      { createdAt: createdBy(maxCutoff) },
      { createdAt: createdBy(minCutoff), $or: [{ verificationLinkUntil: null }, { verificationLinkUntil: { $lte: now } }] },
    ],
  };
}

async function sharedDataOf(userId) {
  const found = await Promise.all(SHARED.map(([Model, field]) => Model.exists({ [field]: userId })));
  return found.some(Boolean);
}

/**
 * Removes the unverified accounts the rule above allows, as of `now`. Resolves with
 * `{ deleted, retained, waiting, skipped }`:
 * - deleted: removed, with their own data (PRIVATE above);
 * - retained: no longer allowed when it came to deleting (verified, or a new link, meanwhile);
 * - waiting: a working verification link exists that the account doesn't record (one made before
 *   it recorded them), so it is kept until that link expires (or 30 days);
 * - skipped: kept because shared data names them (SHARED above).
 *
 * Each account is deleted by one conditional delete that checks the whole rule again at that
 * moment, never by id alone. Verifying is one conditional update on `verified: false`, and a new
 * link first moves `verificationLinkUntil` with one conditional update on the same document: an
 * account verified, or given a new link, at any point before the delete runs is kept. The
 * account's own data is removed only after its delete succeeded, so a person who has just
 * verified never loses a sign-in or a link.
 *
 * Safe to run again, and on several instances at once: a second delete of the same account finds
 * nothing. Rejects on a database error; what was removed until then stays removed.
 */
export async function removeStaleUnverifiedAccounts({
  now = new Date(), minAgeMs = UNVERIFIED_ACCOUNT_MIN_AGE_MS, maxAgeMs = UNVERIFIED_ACCOUNT_MAX_AGE_MS,
} = {}) {
  const rule = eligible({ now, minCutoff: new Date(now.getTime() - minAgeMs), maxCutoff: new Date(now.getTime() - maxAgeMs) });
  const result = { deleted: 0, retained: 0, waiting: 0, skipped: 0 };
  const seen = [];
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const candidates = await User.find({ ...rule, _id: { $nin: seen } }, { _id: 1, createdAt: 1 }).sort({ createdAt: 1, _id: 1 }).limit(BATCH).lean();
    if (!candidates.length) break;
    for (const { _id: id, createdAt } of candidates) {
      seen.push(id);
      // Links made before accounts recorded them: kept while one works, up to the 30 days.
      const pastMaximum = createdAt.getTime() <= now.getTime() - maxAgeMs;
      if (!pastMaximum && await VerificationToken.exists({ user: id, expiresAt: { $gt: now } })) {
        result.waiting += 1;
        continue;
      }
      if (await sharedDataOf(id)) {
        result.skipped += 1;
        logger.warn('accounts.unverified_kept', 'An old unverified account was kept: shared workspace data names it.', { userId: String(id) });
        continue;
      }
      const { deletedCount } = await User.deleteOne({ _id: id, ...rule });
      if (deletedCount !== 1) {
        result.retained += 1;
        continue;
      }
      await Promise.all(PRIVATE.map(([Model, field]) => Model.deleteMany({ [field]: id })));
      result.deleted += 1;
    }
  }
  return result;
}
