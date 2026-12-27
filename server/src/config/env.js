import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

// Resolve server/.env from this file so it loads whatever the working directory is.
// Variables already set by the host (for example Render) take precedence.
dotenv.config({
  path: fileURLToPath(new URL('../../.env', import.meta.url)),
  quiet: true,
});

// Every setting is checked when the server starts (this module is loaded before anything
// listens), so a misconfigured server never accepts traffic. Messages name the setting and
// what it must be, never the value that was found: a value may be a secret pasted by mistake.

export const NODE_ENVS = ['development', 'production', 'test'];
export const MAX_TRUST_PROXY = 10;
const HINT = 'Copy server/.env.example to server/.env and check it, or set it on the host.';

// Never guessed: an unset NODE_ENV used to mean development, which a deployment could reach by
// leaving it out (development keeps emails, links included, readable at /api/dev/emails).
function readNodeEnv(value) {
  if (!value) {
    throw new Error(`NODE_ENV is not set. Set it to "development" on your machine or "production" when deployed. ${HINT}`);
  }
  if (!NODE_ENVS.includes(value)) {
    throw new Error(`NODE_ENV must be exactly "development", "production" or "test". ${HINT}`);
  }
  return value;
}

function readClientUrl(value, nodeEnv) {
  if (!value) {
    throw new Error(`CLIENT_URL is not set. ${HINT}`);
  }
  if (!URL.canParse(value) || !/^https?:$/.test(new URL(value).protocol)) {
    throw new Error(`CLIENT_URL must be an http(s) URL. ${HINT}`);
  }
  // Verification, reset and invitation emails carry secret tokens in links to this address.
  if (nodeEnv === 'production' && new URL(value).protocol !== 'https:') {
    throw new Error('CLIENT_URL must be an https URL in production: emailed links carry sign-in tokens.');
  }
  // Browsers send the origin without a path or trailing slash.
  return new URL(value).origin;
}

function readPort(value) {
  const port = Number(value || 5000);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be a whole number between 1 and 65535.');
  }

  return port;
}

// How many proxies in front of the API may be believed about the client's address. Express
// then takes the client from X-Forwarded-For counting back exactly that many hops, so a
// header made up by the client itself is never believed (rate limits are per client address).
// Only a hop count is accepted: "true" would believe any header. Required in production,
// because only the deployment knows its proxies; elsewhere unset means 0 (believe none).
function readTrustProxy(value, nodeEnv) {
  if (value === undefined || value === '') {
    if (nodeEnv === 'production') {
      throw new Error('TRUST_PROXY is not set. In production, set it to the number of proxies in front of the API, such as 1 behind one load balancer, or 0 if clients connect directly.');
    }
    return 0;
  }
  const hops = /^\d{1,2}$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(hops) || hops > MAX_TRUST_PROXY) {
    throw new Error(`TRUST_PROXY must be a whole number of proxies from 0 to ${MAX_TRUST_PROXY}.`);
  }
  return hops;
}

export const MIN_FORWARDER_SECRET_LENGTH = 32;

// Optional: the secret the Cloudflare Pages /api forwarder sends so its X-SyncSpace-Client-IP
// header is believed (src/middleware/forwardedClient.js). Unset: no forwarder is believed. It
// travels in an HTTP header, which cannot carry spaces at either end or control characters, so
// only visible ASCII is accepted (any generated random string, such as hex or base64, fits).
function readForwarderSecret(value) {
  if (value === undefined || value === '') return undefined;
  if (value.length < MIN_FORWARDER_SECRET_LENGTH) {
    throw new Error(`FORWARDER_SECRET must be at least ${MIN_FORWARDER_SECRET_LENGTH} characters when set. Generate a long random value, or leave it unset when no forwarder is used.`);
  }
  if (!/^[\x21-\x7E]+$/.test(value)) {
    throw new Error('FORWARDER_SECRET may contain only visible ASCII characters (no spaces): it is sent in an HTTP header.');
  }
  return value;
}

/**
 * The server's settings from `source` (process.env by default), checked. Throws an Error that
 * names the first unusable setting. Secrets (JWT_ACCESS_SECRET, MONGODB_URI, RESEND_API_KEY)
 * are checked where they are used: src/config/auth.js, src/config/database.js and
 * src/services/email/emailService.js, all before the server listens (src/server.js).
 * FORWARDER_SECRET is checked here; it is kept as a non-enumerable `forwarderSecret`, so printing
 * or serialising these settings never shows it.
 */
export function readEnv(source = process.env) {
  const nodeEnv = readNodeEnv(source.NODE_ENV);
  const settings = {
    nodeEnv,
    port: readPort(source.PORT),
    clientUrl: readClientUrl(source.CLIENT_URL, nodeEnv),
    trustProxy: readTrustProxy(source.TRUST_PROXY, nodeEnv),
  };
  Object.defineProperty(settings, 'forwarderSecret', { value: readForwarderSecret(source.FORWARDER_SECRET), enumerable: false });
  return settings;
}

export const env = readEnv();
