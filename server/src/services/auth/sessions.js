import mongoose from 'mongoose';
import { readAuthConfig } from '../../config/auth.js';
import { RefreshTokenSession } from '../../models/index.js';
import { disconnectSession, disconnectUser } from '../../realtime/revoke.js';
import { createToken, hashToken } from '../../utils/tokenHash.js';

// ---------- idle timeout ----------
// A sign-in ends after IDLE_TIMEOUT_MS without activity from the person. Only the browser knows
// what they do (clicks, keys, scrolling), so it reports it (POST /api/auth/activity, at most about
// once a minute); nothing else moves the time: not other requests, not refreshing the token, not
// real-time traffic. The time is kept on the sign-in's token documents in MongoDB, so every
// instance sees the same one, and every check that already reads the sign-in (requests, refresh,
// the Socket.io handshake) also requires it to be recent.
export const IDLE_TIMEOUT_MS = 20 * 60 * 1000;
// Activity reports closer together than this are not written again (at most two writes a minute).
export const ACTIVITY_WRITE_INTERVAL_MS = 30 * 1000;
export const IDLE_MESSAGE = 'You were logged out due to inactivity.';

const idleCutoff = (now = new Date()) => new Date(now.getTime() - IDLE_TIMEOUT_MS);
// Recent enough: its last activity, or for tokens from before activity was recorded, its creation.
const recentlyActive = (now) => ({
  $or: [
    { lastUserActivityAt: { $gt: idleCutoff(now) } },
    { lastUserActivityAt: null, createdAt: { $gt: idleCutoff(now) } },
  ],
});
const lastActivityOf = (session) => session.lastUserActivityAt ?? session.createdAt;

const issue = async (user, family, signedInAt = new Date(), lastUserActivityAt = new Date()) => {
  const token = createToken();
  const session = await RefreshTokenSession.create({
    user: user._id, family, signedInAt, lastUserActivityAt, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + readAuthConfig().refreshTtlMs),
  });
  return { token, session };
};

// A new sign-in: a new family.
export const startSession = (user) => issue(user, createToken());

// Revoking also ends the sign-in's real-time connections at once (src/realtime/revoke.js).
export async function revokeFamily(family) {
  const result = await RefreshTokenSession.updateMany({ family, revokedAt: null }, { revokedAt: new Date() });
  disconnectSession(family);
  return result;
}
export async function revokeAllSessions(userId) {
  const result = await RefreshTokenSession.updateMany({ user: userId, revokedAt: null }, { revokedAt: new Date() });
  disconnectUser(userId);
  return result;
}

export const isFamilyActive = (family, userId, now = new Date()) =>
  RefreshTokenSession.exists({ family, user: userId, revokedAt: null, replacedBy: null, expiresAt: { $gt: now }, ...recentlyActive(now) });

/**
 * Ends the sign-in if it has gone idle (and only then): revokes it, which also disconnects its
 * real-time connections. Resolves true if it was idle. Called when a check refused a sign-in, so
 * an idle one is ended at once, not left until each of its parts expires.
 */
export async function endIfIdle(family, now = new Date()) {
  const head = await RefreshTokenSession.findOne({ family, revokedAt: null, replacedBy: null }, { lastUserActivityAt: 1, createdAt: 1 }).lean();
  if (!head || lastActivityOf(head) > idleCutoff(now)) return false;
  await revokeFamily(family);
  return true;
}

/**
 * POST /api/auth/activity: the person did something. Moves the sign-in's last activity to now, on
 * every live token of the family, only while the sign-in is still active (not revoked, not idle):
 * one conditional update, so no request, however timed, can revive a sign-in that has already gone
 * idle. Not written again within ACTIVITY_WRITE_INTERVAL_MS. Resolves false if the sign-in is no
 * longer active.
 */
export async function recordActivity(family, userId, now = new Date()) {
  const live = { family, user: userId, revokedAt: null, expiresAt: { $gt: now } };
  await RefreshTokenSession.updateMany(
    { ...live, $and: [recentlyActive(now), { $or: [{ lastUserActivityAt: null }, { lastUserActivityAt: { $lte: new Date(now.getTime() - ACTIVITY_WRITE_INTERVAL_MS) } }] }] },
    { $max: { lastUserActivityAt: now } },
  );
  return Boolean(await isFamilyActive(family, userId, now));
}

/**
 * Exchanges a refresh token for a new one. Returns { token, session } or, when the token
 * cannot be used, { reason }. Every token works once: presenting a used one again is
 * treated as theft and ends the whole sign-in, except within a few seconds of the first
 * use, when it is far more likely to be two tabs refreshing at the same time.
 */
export async function rotate(rawToken) {
  const now = new Date();
  const current = await RefreshTokenSession.findOne({ tokenHash: hashToken(rawToken) });
  if (!current || current.expiresAt <= now) return { reason: 'unknown' };
  if (current.revokedAt && !current.replacedBy) return { reason: 'revoked' };

  const { rotationGraceMs } = readAuthConfig();
  if (current.replacedBy) {
    const head = await RefreshTokenSession.findOne({ family: current.family, revokedAt: null, replacedBy: null }, { lastUserActivityAt: 1, createdAt: 1 }).lean();
    if (head && now - current.revokedAt <= rotationGraceMs) {
      if (lastActivityOf(head) <= idleCutoff(now)) {
        await revokeFamily(current.family);
        return { reason: 'idle' };
      }
      return { ...(await issue({ _id: current.user }, current.family, current.signedInAt, lastActivityOf(head))), userId: current.user };
    }
    await revokeFamily(current.family);
    return { reason: 'reused' };
  }

  // Refreshing is not activity: an idle sign-in ends here, and a new token keeps the time as it was.
  if (lastActivityOf(current) <= idleCutoff(now)) {
    await revokeFamily(current.family);
    return { reason: 'idle' };
  }
  // Only one request can win the rotation; a concurrent one sees it as already used.
  const next = await issue({ _id: current.user }, current.family, current.signedInAt, lastActivityOf(current));
  const won = await RefreshTokenSession.findOneAndUpdate(
    { _id: current._id, replacedBy: null, revokedAt: null },
    { replacedBy: next.session._id, revokedAt: now },
  );
  if (!won) {
    await next.session.deleteOne();
    return rotate(rawToken);
  }
  return { ...next, userId: current.user };
}

export async function endSession(rawToken) {
  const session = await RefreshTokenSession.findOne({ tokenHash: hashToken(rawToken) });
  if (session) await revokeFamily(session.family);
}

// ---------- the person's own sign-ins (Settings, Phase 4) ----------
// A sign-in is a family; its usable token is the one neither replaced nor revoked. The client
// sees an opaque id for each, a hash of the family, so the family itself (the `sid` of access
// tokens) never leaves the server, and every lookup is limited to the signed-in person's own
// tokens: an id is only ever compared with theirs.

export const sessionId = (family) => hashToken(`session:${family}`);

async function activeFamilies(userId, now = new Date()) {
  // Idle sign-ins are over even before anything has revoked them, so they are not listed.
  return RefreshTokenSession.find({ user: userId, revokedAt: null, replacedBy: null, expiresAt: { $gt: now }, ...recentlyActive(now) }, { family: 1, signedInAt: 1, createdAt: 1 }).lean();
}

/**
 * The person's active sign-ins, this one first, then the most recently active:
 * `[{ id, current, signedInAt, lastActiveAt }]`. `lastActiveAt` is when the sign-in last
 * started or refreshed its token, so it is accurate to within one access-token lifetime.
 * Sign-ins made before `signedInAt` was recorded fall back to their oldest remaining token.
 */
export async function listSessions(userId, currentFamily) {
  const heads = await activeFamilies(userId);
  const missing = heads.filter((h) => !h.signedInAt).map((h) => h.family);
  const oldest = missing.length
    ? new Map((await RefreshTokenSession.aggregate([
      { $match: { user: new mongoose.Types.ObjectId(String(userId)), family: { $in: missing } } },
      { $group: { _id: '$family', first: { $min: '$createdAt' } } },
    ])).map((g) => [g._id, g.first]))
    : new Map();
  return heads
    .map((h) => ({
      id: sessionId(h.family),
      current: h.family === currentFamily,
      signedInAt: (h.signedInAt ?? oldest.get(h.family) ?? h.createdAt).toISOString(),
      lastActiveAt: h.createdAt.toISOString(),
    }))
    .sort((a, b) => Number(b.current) - Number(a.current) || (a.lastActiveAt < b.lastActiveAt ? 1 : -1));
}

/** Ends one of the person's other sign-ins, by its opaque id. 'current' and 'gone' are refusals. */
export async function revokeOwnSession(userId, currentFamily, id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return 'gone';
  if (id === sessionId(currentFamily)) return 'current';
  const head = (await activeFamilies(userId)).find((h) => sessionId(h.family) === id);
  if (!head) return 'gone';
  await revokeFamily(head.family);
  return 'revoked';
}

/** Ends every sign-in of the person except `keepFamily`, and their real-time connections. Resolves with how many. */
export async function revokeOtherSessions(userId, keepFamily) {
  const others = (await activeFamilies(userId)).map((h) => h.family).filter((family) => family !== keepFamily);
  if (!others.length) return 0;
  // By family, not by token: a token issued by a refresh racing this one is revoked with it.
  await RefreshTokenSession.updateMany({ user: userId, revokedAt: null, family: { $in: others } }, { revokedAt: new Date() });
  others.forEach((family) => disconnectSession(family));
  return others.length;
}
