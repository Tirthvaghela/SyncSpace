import { refreshSession, request, sendOnExit } from './http.js';

const open = { skipRefresh: true };
export const authApi = {
  refresh: refreshSession,
  login: (body) => request('post', '/auth/login', body, open),
  signup: (body) => request('post', '/auth/signup', body, open),
  logout: () => request('post', '/auth/logout', null, open),
  // The person did something in the app (idle timeout: src/services/idle.js). Never sent by itself.
  reportActivity: () => request('post', '/auth/activity', null),
  forgot: (email) => request('post', '/auth/forgot', { email }, open),
  // Opening the link proves the address, and the password is chosen there (POST /auth/verify).
  verify: (token, password) => request('post', '/auth/verify', { token, password }, open),
  // QR sign-in (server/src/services/auth/qrLogin.js). This browser, not signed in: a new code
  // ({ token, secret, matchCode, expiresAt, expiresInSeconds }), collecting it ({ status } or, once
  // approved, { status: 'signed-in', accessToken, user }) and giving it up. Another device, signed in:
  // looking at it ({ device, ip, requestedAt, expiresAt, choices }), approving and denying.
  qrCreate: () => request('post', '/auth/qr', null, open),
  qrClaim: (secret) => request('post', '/auth/qr/claim', { secret }, open),
  qrCancel: (secret) => request('post', '/auth/qr/cancel', { secret }, open),
  // The same, as the tab closes or reloads (no answer; the code's 90 seconds end it otherwise).
  qrCancelOnExit: (secret) => sendOnExit('/auth/qr/cancel', { secret }),
  qrScan: (token) => request('post', '/auth/qr/scan', { token }),
  qrApprove: (token, code) => request('post', '/auth/qr/approve', { token, code }),
  qrDeny: (token) => request('post', '/auth/qr/deny', { token }),
  resendVerification: (email) => request('post', '/auth/verify/resend', { email }, open),
  resetPassword: (token, password) => request('post', '/auth/reset', { token, password }, open),
  getInvite: (token) => request('get', `/invites/${encodeURIComponent(token)}`, undefined, open),
  acceptInvite: (token) => request('post', `/invites/${encodeURIComponent(token)}/accept`),
  declineInvite: (token) => request('post', `/invites/${encodeURIComponent(token)}/decline`, null, open),
  // Settings: the signed-in person's own account. The target is always the signed-in person.
  updateProfile: (name) => request('patch', '/auth/me', { name }),
  changePassword: (currentPassword, newPassword) => request('post', '/auth/password', { currentPassword, newPassword }), // { endedSessions }
  sessions: () => request('get', '/auth/sessions'), // { sessions: [{ id, current, signedInAt, lastActiveAt }] }
  endSession: (id) => request('delete', `/auth/sessions/${encodeURIComponent(id)}`),
  endOtherSessions: () => request('delete', '/auth/sessions'), // { endedSessions }
};
