import { readAuthConfig } from '../../config/auth.js';
import { MEMBER_COLORS } from '../../models/constants.js';
import { LoginAttempt, Membership, PasswordResetToken, User, VerificationToken } from '../../models/index.js';
import { publishMembership } from '../../realtime/membership.js';
import { HttpError } from '../../utils/httpError.js';
import { publicUser } from '../../utils/publicUser.js';
import { createToken, hashToken } from '../../utils/tokenHash.js';
import { deliveryFailed, sendEmail } from '../email/emailService.js';
import { alreadyRegisteredEmail, resetEmail, verificationEmail } from '../email/messages.js';
import { isTokenShaped, readEmail, readLogin, readName, readNewPassword, readPasswordChange, readProfileChange } from '../../validators/auth.js';
import { signAccessToken } from './accessTokens.js';
import { clearFailures, lockedForSeconds, recordFailure } from './loginAttempts.js';
import { hashPassword, verifyPassword } from './passwords.js';
import { revokeAllSessions, revokeFamily, revokeOtherSessions, rotate, startSession } from './sessions.js';
import { createQuota } from '../rateQuotas.js';
import { accountLocked, loginFailed, loginRefusedLocked } from '../securityLog.js';
import { logger } from '../../utils/logger.js';
import { count } from '../../utils/metrics.js';

const WRONG_CREDENTIALS = "Email and password don't match.";
const EXPIRED_LINK = 'This link has expired. Request a new one.';
const HOUR = 60 * 60 * 1000;

// ---------- emails to an account: background work, per-account quotas ----------
//
// Sign-up, password reset and resending the verification link answer as soon as the request is
// valid. Everything that depends on whether the account exists (finding it, hashing the new
// password, counting, making a link, sending) happens afterwards, in the background, so the answer
// and its timing do not wait for it. (The work still uses the same server, so heavy background
// work can slow later answers in general; it does not make this answer depend on the account.)
//
// Each email to an account counts against that account's own quota, by account id, taken just
// before it is sent; addresses with no account count nothing. Over a quota, or with Redis
// configured but unavailable (fail-closed), the email is not sent, and nothing about it reaches
// the person asking. Per IP, the routes keep their limits (authRateLimits.js).
export const ACCOUNT_EMAIL_LIMITS = Object.freeze({ reset: 3, verification: 3, notice: 1 });
export const accountEmailQuotas = Object.freeze({
  reset: createQuota({ name: 'account-email-reset', limit: ACCOUNT_EMAIL_LIMITS.reset, windowMs: HOUR, failClosed: true }),
  verification: createQuota({ name: 'account-email-verification', limit: ACCOUNT_EMAIL_LIMITS.verification, windowMs: HOUR, failClosed: true }),
  notice: createQuota({ name: 'account-email-notice', limit: ACCOUNT_EMAIL_LIMITS.notice, windowMs: HOUR, failClosed: true }),
});

// Background work handles its own errors: logged and counted, never an unhandled rejection.
const pending = new Set();
function inBackground(task, work) {
  const run = Promise.resolve()
    .then(work)
    .catch((error) => {
      count('auth.background_failed');
      logger.error('auth.background_failed', `Background ${task} failed (${error?.name ?? 'Error'})`, { task, error });
    })
    .finally(() => { pending.delete(run); });
  pending.add(run);
}

/** Tests: resolves once the background work started so far, and any it started, has finished. */
export async function authBackgroundSettled() {
  while (pending.size) await Promise.all([...pending]);
}

function skipped(kind, user, reason) {
  count('auth.email_skipped');
  count(`auth.email_skipped.${reason}`);
  logger.info('auth.email_skipped', `A ${kind} email was not sent (${reason}).`, { kind, userId: String(user._id), reason });
  return 'skipped';
}

/**
 * Sends one email of `kind` ('reset', 'verification' or 'notice') to `user`, within that
 * account's quota. `makeLink()` (optional) issues the link the email carries, only once the quota
 * allows it, or resolves with null when the account can no longer have one (then nothing is sent
 * and the unit is given back); `message(link)` builds the email; `dropLink(link)` removes a link
 * that certainly never reached anyone. Resolves with 'sent', 'skipped', 'failed' or 'unknown';
 * never rejects for a quota or delivery problem.
 * - Certain failure (the provider was never reached, or refused it): the quota unit is given back
 *   (to the store that counted it) and the link removed.
 * - Uncertain failure (a timeout, a broken connection, a provider error): the email may have
 *   arrived, so its unit stays used and its link stays valid. Never refunded on a guess.
 */
async function emailAccount(kind, user, { makeLink, message, dropLink }) {
  let reservation;
  try {
    const taken = await accountEmailQuotas[kind].take(String(user._id));
    if (!taken.allowed) return skipped(kind, user, 'over-quota');
    reservation = taken.reservation;
  } catch {
    return skipped(kind, user, 'quota-unavailable'); // fail-closed: no email
  }
  let link = null;
  try {
    if (makeLink) link = await makeLink();
  } catch (error) {
    await accountEmailQuotas[kind].give(reservation);
    throw error;
  }
  if (makeLink && !link) {
    await accountEmailQuotas[kind].give(reservation);
    return skipped(kind, user, 'account-changed');
  }
  try {
    await sendEmail(message(link));
    count('auth.email_sent');
    return 'sent';
  } catch (error) {
    if (deliveryFailed(error)) {
      await accountEmailQuotas[kind].give(reservation);
      if (link) await dropLink?.(link);
      count('auth.email_failed');
      return 'failed';
    }
    count('auth.email_unknown');
    return 'unknown';
  }
}

// A new sign-in for `user`: password log-in, email verification and QR sign-in (qrLogin.js).
export async function signedIn(user) {
  const { token, session } = await startSession(user);
  return { refreshToken: token, body: { accessToken: signAccessToken(user, session.family), user: publicUser(user) } };
}

// At most this many links of one kind live per account: a new one removes only the oldest, so an
// earlier email's link keeps working (a stranger's request cannot void the one the owner holds).
export const MAX_LIVE_TOKENS = 3;

/**
 * Issues a new link of this kind (`Model`) for `user`: resolves with `{ token, id }`. The raw
 * token goes only into the email; only its SHA-256 hash is stored. Then every link of this kind
 * beyond the newest MAX_LIVE_TOKENS is removed.
 *
 * Safe when several are issued at once, without a lock or a transaction: links are ranked by
 * (createdAt, _id), a fixed order every request agrees on, and each request removes, after its own
 * insert, those it sees ranked beyond the newest three. One it sees there has three newer links,
 * so it is beyond the newest three in fact too: a newest-three link is never removed. And the
 * request whose insert finished last reads after every insert, so it removes every extra one:
 * once all have finished, at most three remain. (While two are running, a fourth may exist for a
 * moment; it is the oldest.)
 */
async function oneTimeToken(Model, user, ttlMs, expiresAt = new Date(Date.now() + ttlMs)) {
  const token = createToken();
  const created = await Model.create({ user: user._id, tokenHash: hashToken(token), expiresAt });
  const extra = await Model.find({ user: user._id }, { _id: 1 }).sort({ createdAt: -1, _id: -1 }).skip(MAX_LIVE_TOKENS).lean();
  if (extra.length) await Model.deleteMany({ _id: { $in: extra.map((doc) => doc._id) } });
  return { token, id: created._id };
}

// The verification email for `user`, within its quota. Before the link exists, the account
// records until when it will work (verificationLinkUntil, only ever moved later), in one update
// that also requires the account to be still there and unverified. The clean-up of old unverified
// accounts (staleAccounts.js) deletes only while that time has passed, in one conditional delete on
// the same document: of the two, exactly one wins. If the delete won (or the account was verified
// meanwhile), no link is made and nothing is sent.
function emailVerification(user) {
  return emailAccount('verification', user, {
    makeLink: async () => {
      const ttlMs = readAuthConfig().verificationTtlMs;
      const expiresAt = new Date(Date.now() + ttlMs);
      const marked = await User.updateOne({ _id: user._id, verified: false }, { $max: { verificationLinkUntil: expiresAt } });
      return marked.matchedCount === 1 ? oneTimeToken(VerificationToken, user, ttlMs, expiresAt) : null;
    },
    message: (link) => verificationEmail(user, link.token),
    dropLink: (link) => VerificationToken.deleteOne({ _id: link.id }),
  });
}

// Deleting it is what makes it single-use, even when two requests arrive together.
async function useToken(Model, raw) {
  if (!isTokenShaped(raw)) return null;
  const token = await Model.findOneAndDelete({ tokenHash: hashToken(raw) });
  return token?.isUsable() ? token : null;
}

const initialsOf = (name) => {
  const words = name.split(' ');
  return (words[0][0] + (words.length > 1 ? words.at(-1)[0] : '')).toUpperCase();
};

// Answers once the input is valid; the account is made (or its owner told) in the background, so a
// taken email gets exactly the same answer at about the same time.
export async function signup(body) {
  const name = readName(body?.name);
  const email = readEmail(body?.email);
  const password = readNewPassword(body?.password);
  inBackground('sign-up', () => completeSignup({ name, email, password }));
  return { email };
}

async function completeSignup({ name, email, password }) {
  const passwordHash = await hashPassword(password);
  // A taken email: its owner gets an email instead (at most one an hour).
  const existing = await User.findOne({ email });
  if (existing) {
    await emailAccount('notice', existing, { message: () => alreadyRegisteredEmail(existing) });
    return;
  }
  let user;
  try {
    user = await User.create({
      name, firstName: name.split(' ')[0], initials: initialsOf(name), email, passwordHash,
      color: MEMBER_COLORS[(await User.estimatedDocumentCount()) % MEMBER_COLORS.length],
    });
  } catch (error) {
    if (error.code === 11000) return; // signed up twice at the same moment: the other one did it
    throw error;
  }
  // Kept even if this email fails: the person can ask for the link again.
  await emailVerification(user);
}

export async function resendVerification(body) {
  const email = readEmail(body?.email);
  inBackground('verification resend', async () => {
    const user = await User.findOne({ email });
    if (user && !user.verified) await emailVerification(user);
  });
}

// Whoever proves they own the address chooses the password. Every other way into the account
// ends: other verification and reset links, and every sign-in.
async function endAccess(userId) {
  await Promise.all([
    revokeAllSessions(userId),
    VerificationToken.deleteMany({ user: userId }),
    PasswordResetToken.deleteMany({ user: userId }),
  ]);
}

/**
 * POST /api/auth/verify { token, password }. Opening the link proves the address, so the password
 * is set here, by the person holding the link: a password chosen at sign-up, possibly by someone
 * else who typed this address, never survives verification.
 * - The password is checked first, so a weak one never spends the link.
 * - The link is spent atomically (useToken); of two requests with it, one gets it.
 * - One conditional update sets the password and `verified` together, only while the account is
 *   still unverified: a verified account's password is never changed through a verification link,
 *   and a request that loses (another link, or a reset, verified it first) gets no session.
 * - Then every sign-in and every other link ends, and only after that the new session starts. If
 *   a password reset changed the password in the meantime, that new session ends at once (410).
 */
export async function verifyEmail(body) {
  const password = readNewPassword(body?.password);
  const token = await useToken(VerificationToken, body?.token);
  if (!token) throw new HttpError(410, 'This link has expired.');
  const passwordHash = await hashPassword(password);
  const user = await User.findOneAndUpdate(
    { _id: token.user, verified: false },
    { $set: { verified: true, passwordHash } },
    { returnDocument: 'after' },
  );
  if (!user) {
    await VerificationToken.deleteMany({ user: token.user }); // an already verified account needs none
    throw new HttpError(410, 'This link has expired.');
  }
  await endAccess(user._id);
  const { token: refreshToken, session } = await startSession(user);
  // A password reset that finished in between changed the password and ended the sign-ins it saw,
  // possibly before this one started: if the password is no longer the one set here, this sign-in
  // ends too. (A reset that changes it after this check also ends this sign-in, as it exists by then.)
  if (!(await User.exists({ _id: user._id, passwordHash }))) {
    await revokeFamily(session.family);
    throw new HttpError(410, 'This link has expired.');
  }
  return { refreshToken, body: { accessToken: signAccessToken(user, session.family), user: publicUser(user) } };
}

// `context`: { ip } of the request, for the security log (securityLog.js).
export async function login(body, context = {}) {
  const { email, password } = readLogin(body);
  const locked = await lockedForSeconds(email);
  if (locked) {
    loginRefusedLocked({ seconds: locked, context });
    throw new HttpError(429, 'Too many attempts. Try again later.', { retryAfter: locked });
  }

  const user = await User.findOne({ email }).select('+passwordHash');
  if (!(await verifyPassword(user?.passwordHash, password))) {
    loginFailed({ accountId: user?._id, context });
    const lockedNow = await recordFailure(email);
    if (lockedNow) {
      accountLocked({ accountId: user?._id, seconds: lockedNow, context });
      throw new HttpError(429, 'Too many attempts. Try again later.', { retryAfter: lockedNow });
    }
    throw new HttpError(401, WRONG_CREDENTIALS);
  }
  await clearFailures(email);
  // Only someone who knows the password learns that the account is unverified.
  if (!user.verified) throw new HttpError(403, 'Verify your email before logging in.', { unverified: true });
  return signedIn(user);
}

export async function forgotPassword(body) {
  const email = readEmail(body?.email);
  inBackground('password reset', async () => {
    const user = await User.findOne({ email });
    if (!user) return;
    await emailAccount('reset', user, {
      makeLink: () => oneTimeToken(PasswordResetToken, user, readAuthConfig().resetTtlMs),
      message: (link) => resetEmail(user, link.token),
      dropLink: (link) => PasswordResetToken.deleteOne({ _id: link.id }),
    });
  });
}

export async function resetPassword(body) {
  const password = readNewPassword(body?.password); // checked before the token is spent
  const token = await useToken(PasswordResetToken, body?.token);
  if (!token) throw new HttpError(410, EXPIRED_LINK);
  // The reset link proves the address too, so an unverified account becomes verified, with the
  // password chosen here (one update, so neither is ever set without the other).
  const user = await User.findByIdAndUpdate(
    token.user,
    { $set: { passwordHash: await hashPassword(password), verified: true } },
    { returnDocument: 'after' },
  );
  if (!user) throw new HttpError(410, EXPIRED_LINK);
  // Ends every sign-in (which also ends their access tokens, see accessTokens.js) and every link.
  await Promise.all([endAccess(user._id), LoginAttempt.deleteOne({ email: user.email })]);
}

// Resolves with the new session, { idle: true } for a sign-in that ended for inactivity, or null.
export async function refresh(rawToken) {
  const result = await rotate(rawToken);
  if (result.reason) return result.reason === 'idle' ? { idle: true } : null;
  const user = await User.findById(result.userId);
  if (!user) return null;
  return { refreshToken: result.token, body: { accessToken: signAccessToken(user, result.session.family), user: publicUser(user) } };
}

// ---------- the signed-in person's own account (Settings, Phase 4) ----------

const LOCKED = 'Too many attempts. Try again later.';
const WRONG_CURRENT = 'Your current password is wrong.';

/**
 * PATCH /api/auth/me: the signed-in person's own name. `name`, `firstName` and `initials` change
 * together, as at sign-up. Resolves with the public profile. The members of their workspace see it
 * at once: the existing workspace:member-updated event carries the member, as for a role change.
 */
export async function updateProfile(user, body) {
  const { name } = readProfileChange(body);
  const updated = await User.findByIdAndUpdate(
    user._id,
    { $set: { name, firstName: name.split(' ')[0], initials: initialsOf(name) } },
    { returnDocument: 'after', runValidators: true },
  );
  if (!updated) throw new HttpError(401, 'Your session has ended. Log in again.');
  const profile = publicUser(updated);
  const membership = updated.activeWorkspace && await Membership.findOne({ user: updated._id, workspace: updated.activeWorkspace }, { role: 1 });
  if (membership) {
    const workspaceId = String(updated.activeWorkspace);
    await publishMembership(workspaceId, 'workspace:member-updated', { workspaceId, actorId: profile.id, clientMutationId: null, member: { ...profile, role: membership.role } });
  }
  return profile;
}

/**
 * POST /api/auth/password: a new password for the signed-in person, given their current one.
 * Wrong current passwords count towards the same per-email lock as logging in, so a stolen access
 * token cannot be used to guess it. Every other sign-in ends (their refresh and access tokens and
 * real-time connections); this one, `currentFamily`, stays. Outstanding reset links stop working.
 */
export async function changePassword(user, currentFamily, body) {
  const { currentPassword, newPassword } = readPasswordChange(body); // checked before any attempt is counted
  const locked = await lockedForSeconds(user.email);
  if (locked) throw new HttpError(429, LOCKED, { retryAfter: locked });

  const account = await User.findById(user._id).select('+passwordHash');
  if (!(await verifyPassword(account?.passwordHash, currentPassword))) {
    const lockedNow = await recordFailure(user.email);
    if (lockedNow) throw new HttpError(429, LOCKED, { retryAfter: lockedNow });
    throw new HttpError(400, WRONG_CURRENT);
  }
  await clearFailures(user.email);
  if (await verifyPassword(account.passwordHash, newPassword)) throw new HttpError(400, 'Choose a password different from your current one.');

  // Only if the hash is still the one just checked: of two changes at once, one wins.
  const saved = await User.updateOne({ _id: account._id, passwordHash: account.passwordHash }, { $set: { passwordHash: await hashPassword(newPassword) } });
  if (saved.modifiedCount !== 1) throw new HttpError(409, 'Your password was changed at the same moment. Try again.');
  const ended = await revokeOtherSessions(account._id, currentFamily);
  await PasswordResetToken.deleteMany({ user: account._id });
  return { endedSessions: ended };
}
