import { randomInt } from 'node:crypto';
import { QrLoginSession, User } from '../../models/index.js';
import { publishQrStatus } from '../../realtime/qrLogin.js';
import { HttpError } from '../../utils/httpError.js';
import { createToken, hashToken } from '../../utils/tokenHash.js';
import { signedIn } from './authService.js';

// QR sign-in (model: src/models/QrLoginSession.js). The flow:
//
// 1. A browser that is not signed in asks for an attempt: POST /api/auth/qr. It gets the QR token
//    (put in the QR code, as a link to /qr#t=<token> on this site; the fragment never reaches a
//    server), its own browser secret (kept in memory, never shown) and a two-digit number to show.
// 2. Someone signed in and verified on another device scans the code: POST /api/auth/qr/scan.
//    They see which browser is asking (device, IP, time) and three numbers. Scanning signs no one
//    in; it only ties the attempt to that account, and no other account can scan it afterwards.
// 3. They pick the number the asking browser shows and approve: POST /api/auth/qr/approve. A
//    wrong number denies the attempt (QR_MAX_WRONG); they can also deny it: POST /api/auth/qr/deny.
// 4. The asking browser collects the sign-in with its secret: POST /api/auth/qr/claim. A browser
//    that leaves the page or asks for a fresh code first cancels the one it had (POST
//    /api/auth/qr/cancel), so a code left on screen cannot be approved later.
//    Collecting works once only
//    (one conditional update), and as a new, ordinary sign-in of the approver (signedIn(), the
//    same session, cookie and idle rules as a password log-in). Until then the same call answers
//    the attempt's status, which is how the browser waits when its socket is not connected.
//
// Every step is a conditional update in MongoDB, so two instances, two tabs or a replayed request
// can never both succeed; nothing is kept in this process except the "expired" notice timer,
// which only tells the browser sooner what its own countdown and next check say anyway.

export const QR_TTL_MS = 90_000;
// Time left to collect an approved attempt, if its code was about to run out when approved.
export const QR_CLAIM_GRACE_MS = 30_000;
// Wrong numbers allowed before the attempt is cancelled. One: the approver sees three numbers, so
// any more would let someone approve by trying each in turn, which number matching is there to stop.
export const QR_MAX_WRONG = 1;

const EXPIRED = 'This sign-in code has expired. Show a new one on the other device.';
const TAKEN = 'This sign-in code was already scanned by another account.';
const OPEN = ['waiting', 'scanned', 'approved'];

const readToken = (value) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(value)) throw new HttpError(410, EXPIRED);
  return value;
};

// "Chrome on Windows": enough to recognise one's own computer, nothing more.
export function describeDevice(userAgent = '') {
  const browser = [[/Edg\//, 'Edge'], [/OPR\//, 'Opera'], [/Firefox\//, 'Firefox'], [/Chrome\//, 'Chrome'], [/Safari\//, 'Safari']].find(([re]) => re.test(userAgent))?.[1] ?? 'A browser';
  const os = [[/Windows/, 'Windows'], [/Android/, 'Android'], [/iPhone|iPad|iOS/, 'iOS'], [/Mac OS X|Macintosh/, 'macOS'], [/CrOS/, 'ChromeOS'], [/Linux/, 'Linux']].find(([re]) => re.test(userAgent))?.[1];
  return os ? `${browser} on ${os}` : browser;
}

// Three different two-digit numbers including `code`, in random order.
function choicesFor(code) {
  const set = new Set([code]);
  while (set.size < 3) set.add(randomInt(10, 100));
  return [...set].sort(() => randomInt(0, 2) - 0.5);
}

const expiryTimers = new Map();
function noticeAtExpiry(id, ms) {
  const timer = setTimeout(() => { expiryTimers.delete(id); publishQrStatus(id, 'expired'); }, ms);
  timer.unref?.();
  expiryTimers.set(id, timer);
}
function stopNotice(id) {
  clearTimeout(expiryTimers.get(id));
  expiryTimers.delete(id);
}

/** POST /api/auth/qr. Resolves { token, secret, matchCode, expiresAt, expiresInSeconds }. */
export async function createQrLogin({ userAgent, ip } = {}) {
  const token = createToken();
  const secret = createToken();
  const matchCode = randomInt(10, 100);
  const expiresAt = new Date(Date.now() + QR_TTL_MS);
  const attempt = await QrLoginSession.create({
    tokenHash: hashToken(token), secretHash: hashToken(secret), matchCode, expiresAt,
    requester: { userAgent: String(userAgent ?? '').slice(0, 300), ip: String(ip ?? '').slice(0, 64) },
  });
  noticeAtExpiry(String(attempt._id), QR_TTL_MS);
  return { token, secret, matchCode, expiresAt: expiresAt.toISOString(), expiresInSeconds: QR_TTL_MS / 1000 };
}

const openByToken = (token, extra = {}) => ({ tokenHash: hashToken(readToken(token)), status: { $in: OPEN }, expiresAt: { $gt: new Date() }, ...extra });

/**
 * POST /api/auth/qr/scan, signed in and verified. Ties the attempt to `user` (again is fine; another
 * account: 409) and resolves what the approver needs to decide: { device, ip, requestedAt,
 * expiresAt, choices }. Never the number itself.
 */
export async function scanQrLogin(user, token) {
  const now = new Date();
  const attempt = await QrLoginSession.findOneAndUpdate(
    { ...openByToken(token), status: { $in: ['waiting', 'scanned'] }, $or: [{ scannedBy: null }, { scannedBy: user._id }] },
    { $set: { status: 'scanned', scannedBy: user._id, scannedAt: now } },
    { returnDocument: 'before', projection: { matchCode: 1, choices: 1, status: 1, requester: 1, createdAt: 1, expiresAt: 1 } },
  );
  if (!attempt) {
    const other = await QrLoginSession.exists(openByToken(token, { scannedBy: { $nin: [null, user._id] } }));
    throw other ? new HttpError(409, TAKEN) : new HttpError(410, EXPIRED);
  }
  let { choices } = attempt;
  if (!choices?.length) {
    choices = choicesFor(attempt.matchCode);
    await QrLoginSession.updateOne({ _id: attempt._id, choices: { $exists: false } }, { $set: { choices } });
    choices = (await QrLoginSession.findById(attempt._id).select('+choices').lean())?.choices ?? choices;
  }
  if (attempt.status === 'waiting') publishQrStatus(String(attempt._id), 'scanned');
  return {
    device: describeDevice(attempt.requester?.userAgent),
    ip: attempt.requester?.ip || null,
    requestedAt: attempt.createdAt.toISOString(),
    expiresAt: attempt.expiresAt.toISOString(),
    choices,
  };
}

/** POST /api/auth/qr/approve: `code` must be the number the asking browser shows. */
export async function approveQrLogin(user, token, code) {
  const picked = Number(code);
  if (!Number.isInteger(picked)) throw new HttpError(400, 'Pick the number shown on the other device.');
  const now = new Date();
  const scannedByMe = openByToken(token, { status: 'scanned', scannedBy: user._id });
  const approved = await QrLoginSession.findOneAndUpdate(
    { ...scannedByMe, matchCode: picked, wrongAttempts: { $lt: QR_MAX_WRONG } },
    [{ $set: { status: 'approved', approvedBy: user._id, approvedAt: now, expiresAt: { $max: ['$expiresAt', new Date(now.getTime() + QR_CLAIM_GRACE_MS)] } } }],
    { returnDocument: 'after', updatePipeline: true, projection: { _id: 1 } },
  );
  if (approved) {
    publishQrStatus(String(approved._id), 'approved');
    return;
  }
  // Wrong number (or nothing to approve). Counted, and the attempt denied once the count reaches
  // QR_MAX_WRONG, in the same update: a right number sent at the same moment cannot slip in between.
  const wrong = await QrLoginSession.findOneAndUpdate(
    scannedByMe,
    [
      { $set: { wrongAttempts: { $add: ['$wrongAttempts', 1] } } },
      { $set: { status: { $cond: [{ $gte: ['$wrongAttempts', QR_MAX_WRONG] }, 'denied', '$status'] } } },
    ],
    { returnDocument: 'after', updatePipeline: true, projection: { wrongAttempts: 1, status: 1 } },
  );
  if (!wrong) throw new HttpError(410, EXPIRED);
  if (wrong.status === 'denied') {
    stopNotice(String(wrong._id));
    publishQrStatus(String(wrong._id), 'denied');
    throw new HttpError(410, 'That was not the number shown. This sign-in was cancelled for your safety.');
  }
  throw new HttpError(400, "That isn't the number shown on the other device. Check it and try again.", { attemptsLeft: QR_MAX_WRONG - wrong.wrongAttempts });
}

/** POST /api/auth/qr/deny: the approver says no. */
export async function denyQrLogin(user, token) {
  const denied = await QrLoginSession.findOneAndUpdate(
    openByToken(token, { status: 'scanned', scannedBy: user._id }),
    { $set: { status: 'denied' } },
    { projection: { _id: 1 } },
  );
  if (!denied) throw new HttpError(410, EXPIRED);
  stopNotice(String(denied._id));
  publishQrStatus(String(denied._id), 'denied');
}

/**
 * POST /api/auth/qr/claim, by the asking browser with its secret. Approved: resolves
 * { status: 'signed-in', session } once, where `session` is { refreshToken, body } as from a
 * password log-in. Otherwise resolves { status } ('waiting', 'scanned', 'denied' or 'expired').
 */
export async function claimQrLogin(secret) {
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(secret)) return { status: 'expired' };
  const secretHash = hashToken(secret);
  const now = new Date();
  const claimed = await QrLoginSession.findOneAndUpdate(
    { secretHash, status: 'approved', expiresAt: { $gt: now } },
    { $set: { status: 'consumed', consumedAt: now } },
    { returnDocument: 'after', projection: { approvedBy: 1 } },
  );
  if (claimed) {
    stopNotice(String(claimed._id));
    const user = await User.findById(claimed.approvedBy);
    // The approver had to be verified; checked again in case the account changed since.
    if (!user?.verified) return { status: 'expired' };
    return { status: 'signed-in', session: await signedIn(user) };
  }
  const attempt = await QrLoginSession.findOne({ secretHash }, { status: 1, expiresAt: 1 }).lean();
  if (!attempt || attempt.status === 'consumed' || attempt.expiresAt <= now) return { status: 'expired' };
  return { status: attempt.status };
}

/** POST /api/auth/qr/cancel, by the asking browser: its code can no longer be scanned or approved. */
export async function cancelQrLogin(secret) {
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(secret)) return;
  const cancelled = await QrLoginSession.findOneAndUpdate(
    { secretHash: hashToken(secret), status: { $in: ['waiting', 'scanned'] } },
    { $set: { status: 'denied' } },
    { projection: { _id: 1 } },
  );
  if (cancelled) stopNotice(String(cancelled._id));
}
