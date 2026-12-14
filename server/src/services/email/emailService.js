// Sends email through the transport for the current environment (see emailTransport):
// - production: Resend (https://resend.com), configured by RESEND_API_KEY and EMAIL_FROM.
// - development: Resend when both RESEND_API_KEY and EMAIL_FROM are set, so real emails can be
//   tried locally; otherwise kept in memory (`outbox`), readable through GET /api/dev/emails.
// - test: always kept in memory, whatever is set, so a test can never send a real email.
import { logger } from '../../utils/logger.js';
const RESEND_URL = 'https://api.resend.com/emails';
const TIMEOUT_MS = 10_000;
const OUTBOX_LIMIT = 50;
export const outbox = [];

const mask = (address) => address.replace(/^(.).*(@.*)$/, '$1***$2');

// Whether a failed email might still have been delivered: `delivery` is 'failed' when it certainly
// was not (the provider was never reached, or refused it), and 'unknown' when it may have been (the
// request may have reached the provider before the connection broke or the time ran out, or the
// provider answered with a server error). Only a certain failure may give back what the email
// used, such as a quota unit: an email that may have arrived is counted as sent.
export class EmailDeliveryError extends Error {
  constructor(message, { delivery = 'failed' } = {}) {
    super(message);
    this.delivery = delivery;
  }
}

/** True only when `error` says the email certainly was not delivered. */
export const deliveryFailed = (error) => error instanceof EmailDeliveryError && error.delivery === 'failed';

// Connection errors that happen before anything is sent: the provider never got the email.
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

const RESEND_SETTINGS = ['RESEND_API_KEY', 'EMAIL_FROM'];
const isSet = (value) => Boolean(value?.trim());

/** 'resend' or 'outbox': where emails go with these settings. Each email goes to exactly one. */
export function emailTransport(env = process.env) {
  if (env.NODE_ENV === 'production') return 'resend';
  if (env.NODE_ENV === 'development' && RESEND_SETTINGS.every((name) => isSet(env[name]))) return 'resend';
  return 'outbox';
}

/**
 * Checked before the server listens (src/server.js). When emails go through Resend, the settings
 * must be usable, or this throws and the server does not start: in production because nobody
 * could verify an account, reset a password or receive an invitation; in development because
 * every email would fail. Then it logs where emails go, naming settings but never their values.
 */
export function checkEmailTransport(env = process.env, logger = console) {
  if (emailTransport(env) === 'resend') {
    readResendConfig(env);
    logger.log('Emails: sent through Resend.');
    return;
  }
  if (env.NODE_ENV !== 'development') return;
  const [set, unset] = [RESEND_SETTINGS.filter((name) => isSet(env[name])), RESEND_SETTINGS.filter((name) => !isSet(env[name]))];
  const why = set.length ? `${set[0]} is set but ${unset[0]} is not` : 'RESEND_API_KEY and EMAIL_FROM are not set';
  logger.log(`Emails: kept in memory at GET /api/dev/emails, not sent (${why}). Set both to send through Resend.`);
}

// Missing settings are reported by name only; values are never logged.
export function readResendConfig(env = process.env) {
  const missing = RESEND_SETTINGS.filter((name) => !isSet(env[name]));
  if (missing.length) throw new EmailDeliveryError(`Email is not configured: set ${missing.join(' and ')}.`);
  if (!env.EMAIL_FROM.includes('@')) throw new EmailDeliveryError('EMAIL_FROM must be an address, like "SyncSpace <no-reply@example.com>".');
  return { apiKey: env.RESEND_API_KEY.trim(), from: env.EMAIL_FROM.trim() };
}

async function sendWithResend(message, { env, fetch }) {
  const { apiKey, from } = readResendConfig(env);
  let response;
  try {
    response = await fetch(RESEND_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [message.to], subject: message.subject, text: message.text, ...(message.html && { html: message.html }) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    const code = error?.cause?.code ?? error?.code;
    throw new EmailDeliveryError(`Resend could not be reached (${error.name}).`, { delivery: NOT_SENT.has(code) ? 'failed' : 'unknown' });
  }
  // The response body is not logged: it is not needed, and it should never echo the message.
  // A 4xx is a refusal; after a 5xx the provider may still have sent it.
  if (!response.ok) throw new EmailDeliveryError(`Resend refused the email (HTTP ${response.status}).`, { delivery: response.status >= 500 ? 'unknown' : 'failed' });
}

async function keepInMemory(message) {
  outbox.unshift({ ...message, sentAt: new Date().toISOString() });
  outbox.splice(OUTBOX_LIMIT);
}

/**
 * Resolves when the email has been accepted, and rejects with EmailDeliveryError when it
 * cannot be. The failure is logged with a masked address and the subject only, because
 * the body may contain a sign-in link.
 */
export async function sendEmail(message, { env = process.env, fetch = globalThis.fetch } = {}) {
  try {
    if (emailTransport(env) === 'resend') await sendWithResend(message, { env, fetch });
    else await keepInMemory(message);
  } catch (error) {
    const reason = error instanceof EmailDeliveryError ? error.message : 'Unexpected error.';
    logger.error('email.failed', `Email "${message.subject}" to ${mask(message.to)} failed: ${reason}`);
    throw error instanceof EmailDeliveryError ? error : new EmailDeliveryError(reason, { delivery: 'unknown' });
  }
}

// For emails whose outcome must not change the response (forgot password, resend link):
// waiting would let response times reveal which addresses have accounts.
export function sendInBackground(message, options) {
  sendEmail(message, options).catch(() => {}); // already logged
}
