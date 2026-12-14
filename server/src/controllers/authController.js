import { readAuthConfig, REFRESH_COOKIE } from '../config/auth.js';
import * as auth from '../services/auth/authService.js';
import * as qr from '../services/auth/qrLogin.js';
import { endSession, IDLE_MESSAGE, listSessions, recordActivity, revokeOtherSessions, revokeOwnSession } from '../services/auth/sessions.js';
import { HttpError } from '../utils/httpError.js';
import { publicUser } from '../utils/publicUser.js';

const send = (res, data, message = 'OK', status = 200) => res.status(status).json({ success: true, message, data });

const setCookie = (res, token) => res.cookie(REFRESH_COOKIE, token, readAuthConfig().cookie);
// Same attributes when clearing, or browsers keep the old cookie.
const clearCookie = (res) => {
  const { maxAge: ignored, ...options } = readAuthConfig().cookie;
  res.clearCookie(REFRESH_COOKIE, options);
};

const signIn = (res, { refreshToken, body }) => {
  setCookie(res, refreshToken);
  send(res, body);
};

export async function signup(req, res) {
  send(res, await auth.signup(req.body), 'Check your email to finish signing up.', 201);
}

export async function resendVerification(req, res) {
  await auth.resendVerification(req.body);
  send(res, null, 'If that account needs verifying, a new link is on its way.');
}

export async function verifyEmail(req, res) {
  signIn(res, await auth.verifyEmail(req.body));
}

export async function login(req, res) {
  signIn(res, await auth.login(req.body, { ip: req.ip }));
}

export async function refresh(req, res) {
  const token = req.cookies?.[REFRESH_COOKIE];
  const result = typeof token === 'string' && token ? await auth.refresh(token) : null;
  if (!result || result.idle) {
    clearCookie(res);
    res.status(401).json(result?.idle
      ? { success: false, message: IDLE_MESSAGE, data: { idle: true } }
      : { success: false, message: 'Your session has ended. Log in again.' });
    return;
  }
  signIn(res, result);
}

export async function logout(req, res) {
  const token = req.cookies?.[REFRESH_COOKIE];
  if (typeof token === 'string' && token) await endSession(token);
  clearCookie(res);
  send(res, null, 'Logged out');
}

// POST /api/auth/activity: the person did something in the app (idle timeout, sessions.js). Only
// the signed-in person's own sign-in, from the access token; any body is ignored.
export async function postActivity(req, res) {
  if (!(await recordActivity(req.sessionFamily, req.user._id))) throw new HttpError(401, 'Your session has ended. Log in again.');
  send(res, null);
}

export async function me(req, res) {
  send(res, publicUser(req.user));
}

export async function forgotPassword(req, res) {
  await auth.forgotPassword(req.body);
  send(res, null, 'If an account exists for that email, a reset link is on its way.');
}

export async function resetPassword(req, res) {
  await auth.resetPassword(req.body);
  send(res, null, 'Password updated. Log in with your new password.');
}

// ---------- Settings: the signed-in person's own account (Phase 4) ----------
// Every target is the signed-in person and their own sign-in (req.user, req.sessionFamily, both
// from the verified access token); nothing in the request names a user or a family.

export async function patchMe(req, res) {
  send(res, await auth.updateProfile(req.user, req.body), 'Profile updated');
}

// 200 with { endedSessions }. This sign-in and its refresh cookie stay as they are.
export async function postPassword(req, res) {
  send(res, await auth.changePassword(req.user, req.sessionFamily, req.body), 'Password changed. Your other sessions were signed out.');
}

export async function getSessions(req, res) {
  send(res, { sessions: await listSessions(req.user._id, req.sessionFamily) });
}

// One other sign-in, by the opaque id from GET /sessions. Never this one: logging out ends it.
export async function deleteSession(req, res) {
  const outcome = await revokeOwnSession(req.user._id, req.sessionFamily, req.params.id);
  if (outcome === 'current') throw new HttpError(409, "This is the session you're using. Log out to end it.");
  if (outcome === 'gone') throw new HttpError(404, 'This session has already ended.');
  send(res, null, 'Session signed out');
}

// Every other sign-in: 200 with { endedSessions }.
export async function deleteOtherSessions(req, res) {
  send(res, { endedSessions: await revokeOtherSessions(req.user._id, req.sessionFamily) }, 'Other sessions signed out');
}

// ---------- QR sign-in (services/auth/qrLogin.js) ----------

// A new code for this browser, not signed in: 201 with { token, secret, matchCode, expiresAt, expiresInSeconds }.
export async function postQrLogin(req, res) {
  send(res, await qr.createQrLogin({ userAgent: req.get('user-agent'), ip: req.ip }), 'OK', 201);
}

// The asking browser, with its secret: signed in (refresh cookie set, as at log-in) or the status.
export async function postQrClaim(req, res) {
  const result = await qr.claimQrLogin(req.body?.secret);
  if (result.status !== 'signed-in') {
    send(res, { status: result.status });
    return;
  }
  setCookie(res, result.session.refreshToken);
  send(res, { status: 'signed-in', ...result.session.body });
}

// The asking browser gives up its code (leaving the page, or asking for a fresh one). Always 200.
export async function postQrCancel(req, res) {
  await qr.cancelQrLogin(req.body?.secret);
  send(res, null);
}

// The approving device, signed in and verified.
export async function postQrScan(req, res) {
  send(res, await qr.scanQrLogin(req.user, req.body?.token));
}
export async function postQrApprove(req, res) {
  await qr.approveQrLogin(req.user, req.body?.token, req.body?.code);
  send(res, null, 'Approved. The other device is signing in.');
}
export async function postQrDeny(req, res) {
  await qr.denyQrLogin(req.user, req.body?.token);
  send(res, null, 'Sign-in denied.');
}
