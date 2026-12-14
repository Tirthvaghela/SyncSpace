import { MutationRecord } from '../models/index.js';
import { HttpError } from '../utils/httpError.js';
import { hashToken } from '../utils/tokenHash.js';

// Repeats of a write, recognised through MutationRecord (see README, "writes, versions and
// repeats"). A request claims its { user, clientMutationId } before doing any work; the
// record's unique index lets exactly one of several identical requests through. The record
// holds no body until the work has finished, so a repeat that arrives meanwhile waits for it.
// Only successes are kept: a failed request removes its claim, so it can be sent again.

export const REPEAT_WAIT_MS = 5_000;
export const REUSED = 'This clientMutationId was already used for a different request.';
const POLL_MS = 100;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// The same JSON whatever the order of object keys, as the mock does (client/src/mocks/server.js).
const canonical = (value) => JSON.stringify(value, (key, v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
  : v));

/** The fingerprint of a request: method, path and body without its clientMutationId. */
export const requestHash = (method, path, payload) => hashToken(`${method} ${path} ${canonical(payload)}`);

/**
 * Claims `clientMutationId` for `user`. Resolves with `{ record }` when this request should do
 * the work, or `{ existing }` when another request with the same id got there first. A record
 * whose fingerprint differs is refused with 409, as the mock does.
 */
export async function claimMutation({ user, clientMutationId, hash, board = null, ttlMs, busy }) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fields = { user: user._id, clientMutationId, requestHash: hash, board, status: 200, body: null };
      if (ttlMs) fields.expiresAt = new Date(Date.now() + ttlMs);
      return { record: await MutationRecord.create(fields) };
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const existing = await MutationRecord.findOne({ user: user._id, clientMutationId });
      // MongoDB removes expired records about a minute late; until then they are ignored.
      if (existing && existing.expiresAt > new Date()) {
        if (existing.requestHash !== hash) throw new HttpError(409, REUSED);
        return { existing };
      }
      if (existing) await MutationRecord.deleteOne({ _id: existing._id, expiresAt: existing.expiresAt });
    }
  }
  throw new HttpError(409, busy);
}

/**
 * Waits for the request that holds `record` to finish. Resolves with the finished record, or
 * null when that request failed and removed its claim (the caller may then try itself).
 */
export async function finishedMutation(record, busy) {
  const deadline = Date.now() + REPEAT_WAIT_MS;
  for (let current = record; current; current = await MutationRecord.findById(record._id)) {
    if (current.body) return current;
    if (Date.now() >= deadline) throw new HttpError(409, busy);
    await sleep(POLL_MS);
  }
  return null;
}

/** Stores the result on the claim. Results must not be null: null means "still running". */
export async function completeMutation(record, { status, body, board }, session) {
  const done = await MutationRecord.updateOne({ _id: record._id, body: null }, { $set: { status, body, ...(board && { board }) } }, { session });
  if (done.modifiedCount !== 1) throw new Error('The mutation record of this request was lost.');
}

/** Removes a claim after a failure, so the same id can be sent again. */
export const releaseMutation = (record) => MutationRecord.deleteOne({ _id: record._id, body: null }).catch(() => {});

/**
 * The finished result of an earlier request with this id, if there is one, for a request
 * whose target no longer exists (a repeated delete). A different fingerprint is refused with
 * 409; a request still running is waited for. Resolves with the record, or null.
 */
export async function earlierMutation({ user, clientMutationId, hash, busy }) {
  const earlier = await MutationRecord.findOne({ user: user._id, clientMutationId, expiresAt: { $gt: new Date() } });
  if (!earlier) return null;
  if (earlier.requestHash !== hash) throw new HttpError(409, REUSED);
  return finishedMutation(earlier, busy);
}
