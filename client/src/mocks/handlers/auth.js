import { uuid } from '../../lib/ids.js';
import { useMockControl } from '../control.js';
import { clean, fail, membershipOf, notify, publicUser } from './shared.js';

const COOKIE = 'syncspace.mock.refresh'; // plays the part of the httpOnly cookie
const LOCK_MS = 60_000;

const SESSION = 'syncspace.mock.session'; // which of the person's sign-ins this browser is

// Sign-ins, as the server keeps them (Settings, Phase 4): this browser's is the current one. One
// that was ended (revoked) can't be refreshed again; an unknown one (a reset mock database) starts
// afresh, like signing in.
const isoNow = () => new Date().toISOString();
function openSession(db, user, { fresh = false } = {}) {
  db.sessions ??= [];
  const current = db.sessions.find((s) => s.id === localStorage.getItem(SESSION));
  if (current?.revoked && current.userId === user.id && !fresh) fail(401, 'Your session has ended. Log in again.');
  if (!current || current.revoked || current.userId !== user.id || fresh) {
    const id = uuid().replace(/-/g, '').padEnd(64, '0').slice(0, 64);
    db.sessions.push({ id, userId: user.id, signedInAt: isoNow(), lastActiveAt: isoNow(), lastUserActivityAt: Date.now(), revoked: false });
    localStorage.setItem(SESSION, id);
  } else {
    current.lastActiveAt = isoNow();
  }
}
const currentSessionId = () => localStorage.getItem(SESSION);

// Idle timeout, as the server (server/src/services/auth/sessions.js): 20 minutes after the last
// reported activity (POST /auth/activity), a refresh is refused and the sign-in ends. Refreshing
// itself is not activity. Sign-ins from before this was recorded have no time and never go idle.
const IDLE_TIMEOUT_MS = 20 * 60_000;
const IDLE_MESSAGE = 'You were logged out due to inactivity.';
const isIdle = (s) => typeof s?.lastUserActivityAt === 'number' && Date.now() - s.lastUserActivityAt >= IDLE_TIMEOUT_MS;

const session = (user, db, options) => {
  if (db) openSession(db, user, options);
  localStorage.setItem(COOKIE, user.id);
  return { accessToken: `mock.${user.id}.${Date.now() + 15 * 60_000}`, user: publicUser(user) };
};

// The server's rules (server/src/validators/auth.js).
const PASSWORD_RULE = 'Use 10 to 256 characters, with a number or symbol.';
const validPassword = (v) => typeof v === 'string' && v.length >= 10 && v.length <= 256 && /[^A-Za-z\s]/.test(v);
function readName(value) {
  if (value !== undefined && value !== null && typeof value !== 'string') fail(400, 'Check the form and try again.');
  const name = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!name || name.length > 80) fail(400, 'Enter your name, up to 80 characters.');
  if (name.split(' ')[0].length > 40) fail(400, 'Use up to 40 characters for the first word of your name.');
  return name;
}
const onlyFields = (body, fields) => {
  if (!body || typeof body !== 'object' || Object.keys(body).some((k) => !fields.includes(k))) fail(400, 'Check the form and try again.');
};
const initialsOf = (name) => { const w = name.split(' '); return (w[0][0] + (w.length > 1 ? w.at(-1)[0] : '')).toUpperCase(); };
const ownSessions = (db, user) => (db.sessions ?? []).filter((s) => s.userId === user.id && !s.revoked);
const sessionView = (s) => ({ id: s.id, current: s.id === currentSessionId(), signedInAt: s.signedInAt, lastActiveAt: s.lastActiveAt });
const byEmail = (db, email) => db.users.find((u) => u.email === clean(email).toLowerCase());

// ---------- emails and their links, as the server sends them (H1) ----------
// server/src/services/auth/authService.js and middleware/authRateLimits.js:
// - per IP (one browser here): sign-up 10 an hour; forgot and resend 5 a quarter-hour; verify and
//   reset 20 a quarter-hour; over it, 429 "Too many requests. Please try again later.";
// - per account, each email counted when it is sent: reset 3, verification 3, "already registered"
//   notice 1, an hour. Over it, nothing is sent and the answer is the same; addresses with no
//   account count nothing;
// - links: reset links work for 60 minutes, verification links for 24 hours; up to 3 live per
//   account and kind (a new one removes only the oldest); a successful reset or verification ends
//   every link of its kind.
// No mail is sent in mock mode. The first link of a kind for an address is "verify-<email>" or
// "reset-<email>"; later ones add "~2", "~3", and so on. useMockControl's emailDelivery: 'fail'
// makes delivery fail for certain, as the server treats a refused email: the account stays, the
// link is not kept and the email is not counted.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const LINK_LIFETIME_MS = { verify: 24 * HOUR, reset: HOUR };
export const MAX_LIVE_LINKS = 3;
const ACCOUNT_EMAILS_PER_HOUR = { reset: 3, verify: 3, notice: 1 };
const IP_LIMITS = { signup: [10, HOUR], email: [5, 15 * MINUTE], token: [20, 15 * MINUTE] };
const LIMITED = 'Too many requests. Please try again later.';
const ADDRESS = 'Use a full address, like name@company.com';
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// As express-rate-limit counts: every request, refused ones too.
function perIp(db, name) {
  const [limit, windowMs] = IP_LIMITS[name];
  db.ipLimits ??= {};
  const now = Date.now();
  if (!db.ipLimits[name] || db.ipLimits[name].resetAt <= now) db.ipLimits[name] = { count: 0, resetAt: now + windowMs };
  db.ipLimits[name].count += 1;
  if (db.ipLimits[name].count > limit) fail(429, LIMITED);
}
// The server's readEmail (server/src/validators/auth.js).
function readEmail(value) {
  if (value === undefined || value === null) fail(400, ADDRESS);
  if (typeof value !== 'string') fail(400, 'Check the form and try again.');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_SHAPE.test(email)) fail(400, ADDRESS);
  return email;
}
// One email of `kind` to `user`, within the account's hour; false when it is not sent.
function sendAccountEmail(db, user, kind) {
  db.accountEmails ??= {};
  const key = `${kind}:${user.id}`;
  const now = Date.now();
  if (!db.accountEmails[key] || db.accountEmails[key].resetAt <= now) db.accountEmails[key] = { count: 0, resetAt: now + HOUR };
  if (db.accountEmails[key].count >= ACCOUNT_EMAILS_PER_HOUR[kind]) return false; // skipped silently
  if (useMockControl.getState().emailDelivery === 'fail') return false; // refused: not counted, no link
  db.accountEmails[key].count += 1;
  return true;
}
// A new link of `type` ('verify' or 'reset') for `user`; keeps the newest MAX_LIVE_LINKS.
function issueLink(db, type, user) {
  db.authLinks ??= [];
  db.authLinkCounts ??= {};
  const key = `${type}:${user.id}`;
  const n = (db.authLinkCounts[key] = (db.authLinkCounts[key] ?? 0) + 1);
  const token = n === 1 ? `${type}-${user.email}` : `${type}-${user.email}~${n}`;
  db.authLinks.push({ type, userId: user.id, token, expiresAt: Date.now() + LINK_LIFETIME_MS[type] });
  const mine = db.authLinks.filter((l) => l.type === type && l.userId === user.id);
  const extra = new Set(mine.slice(0, Math.max(0, mine.length - MAX_LIVE_LINKS)));
  db.authLinks = db.authLinks.filter((l) => !extra.has(l));
  return token;
}
// The live link with this token, or null.
function linkFor(db, type, token) {
  const link = (db.authLinks ?? []).find((l) => l.type === type && l.token === clean(token));
  return link && link.expiresAt > Date.now() ? link : null;
}
const endLinks = (db, type, userId) => { db.authLinks = (db.authLinks ?? []).filter((l) => !(l.type === type && l.userId === userId)); };
// After the address is proven (verification or reset): every sign-in and every link of the account ends.
function endAccess(db, user) {
  endLinks(db, 'verify', user.id);
  endLinks(db, 'reset', user.id);
  (db.sessions ?? []).forEach((s) => { if (s.userId === user.id) s.revoked = true; });
}
// The server's readNewPassword (server/src/validators/auth.js): a missing password gets the rule, a
// value of the wrong type a general message.
function readNewPassword(value) {
  if (value === undefined || value === null) fail(400, PASSWORD_RULE);
  if (typeof value !== 'string') fail(400, 'Check the form and try again.');
  if (!validPassword(value)) fail(400, PASSWORD_RULE);
  return value;
}

function inviteFor(ctx) {
  const invite = ctx.db.invites.find((i) => i.token === ctx.params[0]);
  if (!invite || invite.status !== 'pending') fail(404, 'This invitation is no longer valid. Ask for a new one.');
  return invite;
}

// QR sign-in, as the server (server/src/services/auth/qrLogin.js): a code this browser shows, scanned
// and approved by a signed-in, verified person elsewhere (the tests play that part with
// m.server.handle), then collected once with this browser's secret. Same rules: one account per
// code, the number must match (a wrong one cancels it), 90 seconds, single use.
const QR_TTL_MS = 90_000;
const QR_MAX_WRONG = 1;
const QR_EXPIRED = 'This sign-in code has expired. Show a new one on the other device.';
const randomCode = () => 10 + Math.floor(Math.random() * 90);
const qrToken = () => (uuid() + uuid()).replace(/-/g, '').slice(0, 43);
function openQr(db, token, user) {
  const attempt = (db.qrLogins ?? []).find((q) => q.token === token && ['waiting', 'scanned', 'approved'].includes(q.status) && q.expiresAt > Date.now());
  if (!attempt) fail(410, QR_EXPIRED);
  if (user && attempt.scannedBy && attempt.scannedBy !== user.id) fail(409, 'This sign-in code was already scanned by another account.');
  return attempt;
}
const qrStatusOf = (attempt) => (!attempt || attempt.status === 'consumed' || attempt.expiresAt <= Date.now() ? 'expired' : attempt.status);

const qrRoutes = [
  ['POST', '/auth/qr', ({ db }) => {
    db.qrLogins = (db.qrLogins ?? []).filter((q) => q.expiresAt > Date.now() - 60_000);
    const attempt = { token: qrToken(), secret: qrToken(), matchCode: randomCode(), status: 'waiting', scannedBy: null, approvedBy: null, wrong: 0, choices: null, expiresAt: Date.now() + QR_TTL_MS, createdAt: isoNow() };
    db.qrLogins.push(attempt);
    return { token: attempt.token, secret: attempt.secret, matchCode: attempt.matchCode, expiresAt: new Date(attempt.expiresAt).toISOString(), expiresInSeconds: QR_TTL_MS / 1000 };
  }, { open: true }],
  ['POST', '/auth/qr/claim', ({ db, body }) => {
    const attempt = (db.qrLogins ?? []).find((q) => q.secret === body?.secret);
    if (attempt?.status === 'approved' && attempt.expiresAt > Date.now()) {
      attempt.status = 'consumed';
      const user = db.users.find((u) => u.id === attempt.approvedBy);
      if (!user?.verified) return { status: 'expired' };
      return { status: 'signed-in', ...session(user, db, { fresh: true }) };
    }
    return { status: qrStatusOf(attempt) };
  }, { open: true }],
  ['POST', '/auth/qr/cancel', ({ db, body }) => {
    const attempt = (db.qrLogins ?? []).find((q) => q.secret === body?.secret && ['waiting', 'scanned'].includes(q.status));
    if (attempt) attempt.status = 'denied';
    return null;
  }, { open: true }],
  ['POST', '/auth/qr/scan', ({ db, body, user }) => {
    if (!user.verified) fail(403, 'Verify your email first.');
    const attempt = openQr(db, body?.token, user);
    if (attempt.status === 'approved') fail(410, QR_EXPIRED);
    attempt.status = 'scanned';
    attempt.scannedBy = user.id;
    attempt.choices ??= [...new Set([attempt.matchCode, randomCode(), randomCode(), randomCode()])].slice(0, 3).sort(() => Math.random() - 0.5);
    return { device: 'Chrome on Windows', ip: '203.0.113.7', requestedAt: attempt.createdAt, expiresAt: new Date(attempt.expiresAt).toISOString(), choices: attempt.choices };
  }],
  ['POST', '/auth/qr/approve', ({ db, body, user }) => {
    const attempt = openQr(db, body?.token, user);
    if (attempt.status !== 'scanned' || attempt.scannedBy !== user.id) fail(410, QR_EXPIRED);
    if (Number(body?.code) !== attempt.matchCode) {
      attempt.wrong += 1;
      if (attempt.wrong >= QR_MAX_WRONG) {
        attempt.status = 'denied';
        fail(410, 'That was not the number shown. This sign-in was cancelled for your safety.');
      }
      fail(400, "That isn't the number shown on the other device. Check it and try again.", { attemptsLeft: QR_MAX_WRONG - attempt.wrong });
    }
    attempt.status = 'approved';
    attempt.approvedBy = user.id;
    attempt.expiresAt = Math.max(attempt.expiresAt, Date.now() + 30_000);
    return null;
  }, { saveOnError: true }],
  ['POST', '/auth/qr/deny', ({ db, body, user }) => {
    const attempt = openQr(db, body?.token, user);
    if (attempt.status !== 'scanned' || attempt.scannedBy !== user.id) fail(410, QR_EXPIRED);
    attempt.status = 'denied';
    return null;
  }],
];

export default [
  ...qrRoutes,
  ['POST', '/auth/refresh', ({ db }) => {
    // A first visit starts signed in as the default demo user.
    const id = localStorage.getItem(COOKIE) ?? 'mp';
    const user = db.users.find((u) => u.id === id);
    if (!user) fail(401, 'Your session has ended. Log in again.');
    const current = (db.sessions ?? []).find((s) => s.id === currentSessionId() && s.userId === user.id && !s.revoked);
    if (isIdle(current)) {
      current.revoked = true;
      localStorage.setItem(COOKIE, 'none'); // the server clears the cookie
      fail(401, IDLE_MESSAGE, { idle: true });
    }
    return session(user, db);
  }, { open: true, saveOnError: true }],
  // The person did something in the app; only while the sign-in is still active (never revives it).
  ['POST', '/auth/activity', ({ db, user }) => {
    const current = (db.sessions ?? []).find((s) => s.id === currentSessionId() && s.userId === user.id && !s.revoked);
    if (!current || isIdle(current)) fail(401, 'Your session has ended. Log in again.');
    current.lastUserActivityAt = Date.now();
    return null;
  }],

  ['POST', '/auth/login', ({ db, body }) => {
    const email = clean(body.email).toLowerCase();
    const failures = db.loginFailures[email] ?? { count: 0, until: 0 };
    if (failures.until > Date.now()) {
      fail(429, 'Too many attempts. Try again in a minute.', { retryAfter: Math.ceil((failures.until - Date.now()) / 1000) });
    }
    const user = byEmail(db, email);
    if (!user || user.password !== body.password) {
      const count = failures.count + 1;
      db.loginFailures[email] = { count: count % 5, until: count >= 5 ? Date.now() + LOCK_MS : 0 };
      fail(401, "Email and password don't match.");
    }
    if (!user.verified) fail(403, 'Verify your email before logging in.', { unverified: true });
    delete db.loginFailures[email];
    return session(user, db, { fresh: true });
  }, { open: true, saveOnError: true }],

  ['POST', '/auth/signup', ({ db, body }) => {
    perIp(db, 'signup');
    const name = clean(body.name);
    const email = clean(body.email).toLowerCase();
    if (!name || !email || String(body.password).length < 10) fail(400, 'Check the form and try again.');
    readName(name); // the first-word rule, as the server
    // Like the server: a taken email gets the same answer, so sign-up never reveals accounts; its
    // owner gets a notice instead, at most one an hour.
    const existing = byEmail(db, email);
    if (existing) {
      sendAccountEmail(db, existing, 'notice');
      return { email };
    }
    const words = name.split(/\s+/);
    const user = {
      id: `u${uuid().slice(0, 8)}`, name, firstName: words[0], email, password: body.password, verified: false, area: '',
      initials: (words[0][0] + (words.length > 1 ? words.at(-1)[0] : '')).toUpperCase(), color: `var(--user-${(db.users.length % 8) + 1})`,
    };
    db.users.push(user);
    // Kept even if the email fails: the person can ask for the link again.
    if (sendAccountEmail(db, user, 'verify')) issueLink(db, 'verify', user);
    return { email };
  }, { open: true, saveOnError: true }],

  ['POST', '/auth/logout', ({ db }) => {
    const ended = (db.sessions ?? []).find((s) => s.id === currentSessionId());
    if (ended) ended.revoked = true;
    localStorage.setItem(COOKIE, 'none');
    return null;
  }, { open: true }],
  // The same answer whether or not the account exists; the email (if any) is the account's business.
  ['POST', '/auth/forgot', ({ db, body }) => {
    perIp(db, 'email');
    const user = byEmail(db, readEmail(body?.email));
    if (user && sendAccountEmail(db, user, 'reset')) issueLink(db, 'reset', user);
    return null;
  }, { open: true, saveOnError: true }],
  ['POST', '/auth/verify/resend', ({ db, body }) => {
    perIp(db, 'email');
    const user = byEmail(db, readEmail(body?.email));
    if (user && !user.verified && sendAccountEmail(db, user, 'verify')) issueLink(db, 'verify', user);
    return null;
  }, { open: true, saveOnError: true }],
  // As the server (authService.js verifyEmail): opening the link proves the address, so the
  // password is chosen here. Checked before the link is spent; then the link is spent, and only an
  // unverified account takes the password and becomes verified; then every sign-in and every
  // verification and reset link ends, and a new sign-in starts.
  ['POST', '/auth/verify', ({ db, body }) => {
    perIp(db, 'token');
    const password = readNewPassword(body?.password);
    const link = linkFor(db, 'verify', body?.token);
    if (link) db.authLinks = db.authLinks.filter((l) => l !== link); // single-use, as the server
    const user = link && db.users.find((u) => u.id === link.userId);
    if (!user) fail(410, 'This link has expired.');
    if (user.verified) {
      endLinks(db, 'verify', user.id); // a verified account needs none, and its password stays
      fail(410, 'This link has expired.');
    }
    user.password = password;
    user.verified = true;
    endAccess(db, user);
    return session(user, db, { fresh: true });
  }, { open: true, saveOnError: true }],
  ['POST', '/auth/reset', ({ db, body }) => {
    perIp(db, 'token');
    if (!validPassword(body?.password)) fail(400, PASSWORD_RULE); // checked before the link is spent
    const link = linkFor(db, 'reset', body?.token);
    const user = link && db.users.find((u) => u.id === link.userId);
    if (!user) fail(410, 'This link has expired. Request a new one.');
    // The reset link proves the address too: an unverified account becomes verified.
    user.password = body.password;
    user.verified = true;
    endAccess(db, user); // as the server: every sign-in, reset link and verification link ends
    delete db.loginFailures[user.email]; // a reset also clears a login lock
    return null;
  }, { open: true, saveOnError: true }],

  // ---------- Settings (Phase 4), as server/src/services/auth/authService.js and sessions.js ----------
  ['PATCH', '/auth/me', (ctx) => {
    onlyFields(ctx.body, ['name']);
    const name = readName(ctx.body.name);
    Object.assign(ctx.user, { name, firstName: name.split(' ')[0], initials: initialsOf(name) });
    const profile = publicUser(ctx.user);
    const membership = membershipOf(ctx.db, ctx.user.id);
    if (membership) {
      const to = ctx.db.memberships.filter((m) => m.workspaceId === membership.workspaceId).map((m) => m.userId);
      ctx.emit('workspace:member-updated', { workspaceId: membership.workspaceId, actorId: ctx.user.id, clientMutationId: null, member: { ...profile, role: membership.role } }, to);
    }
    return profile;
  }],
  ['POST', '/auth/password', (ctx) => {
    const { db, user, body } = ctx;
    onlyFields(body, ['currentPassword', 'newPassword']);
    if (typeof body.currentPassword !== 'string' || !body.currentPassword || body.currentPassword.length > 256) fail(400, 'Enter your current password.');
    if (!validPassword(body.newPassword)) fail(400, PASSWORD_RULE);
    // Wrong current passwords count towards the same lock as logging in.
    const failures = db.loginFailures[user.email] ?? { count: 0, until: 0 };
    if (failures.until > Date.now()) fail(429, 'Too many attempts. Try again later.', { retryAfter: Math.ceil((failures.until - Date.now()) / 1000) });
    if (body.currentPassword !== user.password) {
      const count = failures.count + 1;
      db.loginFailures[user.email] = { count: count % 5, until: count >= 5 ? Date.now() + LOCK_MS : 0 };
      if (count >= 5) fail(429, 'Too many attempts. Try again later.', { retryAfter: LOCK_MS / 1000 });
      fail(400, 'Your current password is wrong.');
    }
    delete db.loginFailures[user.email];
    if (body.newPassword === user.password) fail(400, 'Choose a password different from your current one.');
    user.password = body.newPassword;
    const others = ownSessions(db, user).filter((s) => s.id !== currentSessionId());
    others.forEach((s) => { s.revoked = true; });
    return { endedSessions: others.length };
  }, { saveOnError: true }],
  ['GET', '/auth/sessions', ({ db, user }) => {
    // This browser's sign-in is recorded by POST /auth/refresh, which every page load sends first.
    const sessions = ownSessions(db, user).map(sessionView)
      .sort((a, b) => Number(b.current) - Number(a.current) || (a.lastActiveAt < b.lastActiveAt ? 1 : -1));
    return { sessions };
  }],
  ['DELETE', '/auth/sessions/:id', (ctx) => {
    if (ctx.params[0] === currentSessionId()) fail(409, "This is the session you're using. Log out to end it.");
    const target = ownSessions(ctx.db, ctx.user).find((s) => s.id === ctx.params[0]);
    if (!target) fail(404, 'This session has already ended.');
    target.revoked = true;
    return null;
  }],
  ['DELETE', '/auth/sessions', ({ db, user }) => {
    const others = ownSessions(db, user).filter((s) => s.id !== currentSessionId());
    others.forEach((s) => { s.revoked = true; });
    return { endedSessions: others.length };
  }],

  ['GET', '/invites/:token', (ctx) => {
    const invite = inviteFor(ctx);
    const { name, badge } = ctx.db.workspaces.find((w) => w.id === invite.workspaceId);
    return { email: invite.email, role: invite.role, expiresAt: invite.expiresAt, workspace: { name, badge }, inviter: publicUser(ctx.db.users.find((u) => u.id === invite.inviterId)) };
  }, { open: true }],
  ['POST', '/invites/:token/decline', (ctx) => { inviteFor(ctx).status = 'declined'; return null; }, { open: true }],
  ['POST', '/invites/:token/accept', (ctx) => {
    const invite = inviteFor(ctx);
    if (ctx.user.email !== invite.email) fail(403, `This invitation is for ${invite.email}. Log in with that account to accept it.`);
    if (membershipOf(ctx.db, ctx.user.id)) fail(409, 'You already belong to a workspace.');
    ctx.db.memberships.push({ userId: ctx.user.id, workspaceId: invite.workspaceId, role: invite.role });
    invite.status = 'accepted';
    notify(ctx, invite.inviterId, { type: 'role', text: 'accepted your invitation' });
    return null;
  }],
];
