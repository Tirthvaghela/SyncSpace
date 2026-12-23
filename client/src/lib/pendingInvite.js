import { safeReturnPath } from './safeReturnPath.js';

// The invitation someone was looking at before signing up or logging in, kept in this browser so
// it survives sign-up and the verification link (which email apps often open in a new tab).
// Only the app path "/invite/<token>" is kept: never an access or refresh token. The server
// still decides everything about the invitation when it is opened again. Kept for 7 days at most,
// as long as an invitation lasts, and forgotten once accepted, declined or found invalid.
const KEY = 'syncspace.pendingInvite';
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const INVITE_PATH = /^\/invite\/[A-Za-z0-9_-]{8,128}$/;

export const isInvitePath = (path) => typeof path === 'string' && INVITE_PATH.test(path) && safeReturnPath(path) === path;

export function rememberInvite(path) {
  if (!isInvitePath(path)) return;
  try { localStorage.setItem(KEY, JSON.stringify({ path, at: Date.now() })); } catch { /* storage unavailable: the link still works */ }
}

/** The remembered invitation path, or null. */
export function pendingInvite() {
  try {
    const { path, at } = JSON.parse(localStorage.getItem(KEY) ?? 'null') ?? {};
    if (isInvitePath(path) && typeof at === 'number' && Date.now() - at < MAX_AGE_MS) return path;
    localStorage.removeItem(KEY);
  } catch { /* unreadable: nothing remembered */ }
  return null;
}

export function forgetInvite() {
  try { localStorage.removeItem(KEY); } catch { /* nothing to do */ }
}
