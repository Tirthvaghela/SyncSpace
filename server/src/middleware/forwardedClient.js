import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

// The client's address when requests arrive through the Cloudflare Pages /api forwarder.
//
// The forwarder is a Cloudflare Worker, and Cloudflare gives every request it makes to another
// site the same address (2a06:98c0:3600::103), so without this every person using the site would
// share one count in every limit per address (sign-in, sign-up, emails, the API as a whole), and
// QR sign-in and the security log would show that address. The forwarder therefore sends the
// person's own address (Cloudflare's CF-Connecting-IP) in X-SyncSpace-Client-IP, with the secret
// both sides share (FORWARDER_SECRET, src/config/env.js) in X-SyncSpace-Forwarder.
//
// - Believed only when the secret matches (compared in constant time) and the address is a plain
//   IPv4 or IPv6 address. Then req.ip is that address: the rate limiters, QR sign-in and the
//   security log all read req.ip.
// - Otherwise both headers are ignored, and req.ip is what Express reads through the trusted
//   proxies (TRUST_PROXY), exactly as without this middleware. A request is never refused here.
// - Both headers are always removed, believed or not, so the secret reaches no route, log or
//   response. Nothing is logged here.
//
// Express middleware only: Socket.io connects to the API directly, not through the forwarder, and
// never passes through Express.

export const FORWARDER_HEADER = 'x-syncspace-forwarder';
export const CLIENT_IP_HEADER = 'x-syncspace-client-ip';
const PRIVATE_HEADERS = new Set([FORWARDER_HEADER, CLIENT_IP_HEADER]);

// Both sides hashed first, so the comparison takes the same time whatever either length is.
const digest = (value) => createHash('sha256').update(value, 'utf8').digest();

// A plain address only: no list, port or IPv6 zone ("fe80::1%eth0").
const isPlainAddress = (value) => typeof value === 'string' && isIP(value) !== 0 && !value.includes('%');

function removePrivateHeaders(req) {
  for (const name of PRIVATE_HEADERS) delete req.headers[name];
  const raw = req.rawHeaders;
  if (!Array.isArray(raw)) return;
  for (let i = raw.length - 2; i >= 0; i -= 2) {
    if (PRIVATE_HEADERS.has(String(raw[i]).toLowerCase())) raw.splice(i, 2);
  }
}

/**
 * The middleware, for `secret` (FORWARDER_SECRET; when it is not set, no forwarder is believed
 * and the headers are only removed). Register it right after `trust proxy` and before anything
 * that reads req.ip.
 */
export function forwardedClient({ secret } = {}) {
  const expected = secret ? digest(secret) : null;

  return function forwardedClientMiddleware(req, res, next) {
    const presented = req.headers[FORWARDER_HEADER];
    const address = req.headers[CLIENT_IP_HEADER];
    removePrivateHeaders(req);

    const trusted = expected !== null
      && typeof presented === 'string'
      && timingSafeEqual(digest(presented), expected);
    if (trusted && isPlainAddress(address)) {
      // An own property hides Express's req.ip getter for this request only.
      Object.defineProperty(req, 'ip', { value: address, configurable: true, enumerable: true, writable: false });
    }
    next();
  };
}
