// The QR sign-in code a phone is approving (QrApprovePage.jsx), kept in this tab's sessionStorage
// while the person logs in first, so login can bring them straight back to /qr. Never logged, never
// sent anywhere but POST /api/auth/qr/scan|approve|deny; removed once the code is used or refused.
//
// Stored with the time it was scanned. A code lives 90 seconds on the server (QR_TTL_MS in
// server/src/services/auth/qrLogin.js); after FRESH_MS it can only be expired, so it no longer
// steers a later, unrelated login back to /qr (the /qr page itself still shows it as expired).
const KEY = 'syncspace.qr.token';
export const FRESH_MS = 2 * 60 * 1000;

function read() {
  const raw = sessionStorage.getItem(KEY);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (typeof value?.token === 'string' && Number.isFinite(value.at)) return value;
  } catch { /* a token saved by an older version of this page: no time known */ }
  return { token: raw, at: 0 };
}

export function savePendingQr(token) {
  sessionStorage.setItem(KEY, JSON.stringify({ token, at: Date.now() }));
}

/** The pending code, or null. `fresh`: only one scanned within FRESH_MS. */
export function pendingQr({ fresh = false } = {}) {
  const value = read();
  if (!value) return null;
  if (fresh && Date.now() - value.at > FRESH_MS) return null;
  return value.token;
}

export function clearPendingQr() {
  sessionStorage.removeItem(KEY);
}
