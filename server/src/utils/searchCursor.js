import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

// Search cursors (Phase 19.0): base64url(payload) "." base64url(HMAC-SHA256). The payload holds
// only where the last page ended: { v, t: type, s: last score, i: last id, n: results so far,
// x: expiry in seconds }. The signature also covers values the server takes from the session on
// every request (user, active workspace, normalised query, type, page size), so those never
// travel in the cursor and a cursor from another person, workspace or search does not verify.
// Nothing in a cursor ever widens or narrows what may be searched.

export const CURSOR_TTL_MS = 15 * 60 * 1000;
const b64 = (buffer) => Buffer.from(buffer).toString('base64url');
// A key of its own, derived from the access-token secret (no new setting; rotating that secret
// ends every cursor).
const keyFor = (secret) => Buffer.from(hkdfSync('sha256', secret, 'syncspace-search-cursor', 'v1', 32));
const mac = (secret, body, binding) => createHmac('sha256', keyFor(secret)).update(`${body}\n${binding.join('\n')}`).digest();

/** A signed cursor for `payload` ({ t, s, i, n }), valid for 15 minutes from `now`. */
export function signCursor({ secret, binding, payload, now = Date.now() }) {
  const body = b64(JSON.stringify({ v: 1, ...payload, x: Math.floor((now + CURSOR_TTL_MS) / 1000) }));
  return `${body}.${b64(mac(secret, body, binding))}`;
}

/** The payload of a cursor made by signCursor for this binding, unexpired; otherwise null. */
export function readCursor({ secret, binding, cursor, now = Date.now() }) {
  if (typeof cursor !== 'string') return null;
  const [body, signature, extra] = cursor.split('.');
  if (!body || !signature || extra !== undefined || !/^[\w-]+$/.test(body) || !/^[\w-]+$/.test(signature)) return null;
  const expected = mac(secret, body, binding);
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const valid = payload?.v === 1 && typeof payload.t === 'string' && Number.isFinite(payload.s)
    && typeof payload.i === 'string' && /^[a-f0-9]{24}$/.test(payload.i)
    && Number.isInteger(payload.n) && payload.n > 0 && Number.isInteger(payload.x);
  if (!valid || payload.x * 1000 <= now) return null;
  return payload;
}
