import { createHash } from 'node:crypto';

// Cloudinary's REST API, called directly with fetch (no SDK; approved). Every asset is uploaded
// as `type=private`, so it can only be reached through a signed, expiring download link.
// Requests are signed as Cloudinary documents (https://cloudinary.com/documentation/authentication_signatures):
// every parameter except file, cloud_name, resource_type and api_key, sorted by name, joined as
// name=value with &, followed directly by the API secret, SHA-1 in hex. A signature is valid for
// one hour from its timestamp. The Admin API uses Basic authentication.
//
// Errors never carry the secret or a signature: messages name the step and the HTTP status.

export const TIMEOUT_MS = 10_000;
export const RESOURCE_TYPES = ['image', 'raw', 'video'];

export class CloudinaryError extends Error {
  /** `retryable`: a timeout, a network failure, 429 or 5xx; anything else will fail again. */
  constructor(message, { status = 0, retryable = false } = {}) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

const present = (value) => value !== undefined && value !== null && value !== '';

/** The signature of `params` (strings or numbers) with `secret`. */
export function sign(params, secret) {
  const base = Object.keys(params).filter((key) => present(params[key])).sort()
    .map((key) => `${key}=${params[key]}`)
    .join('&');
  return createHash('sha1').update(`${base}${secret}`).digest('hex');
}

const seconds = (date) => Math.floor(date.getTime() / 1000);
const api = (config, path) => `${config.apiBase}/v1_1/${config.cloudName}/${path}`;
// Public ids contain "/" (folders); each part is encoded on its own.
const idPath = (publicId) => publicId.split('/').map(encodeURIComponent).join('/');

/**
 * The fields a browser posts, with the file, to `url` to upload this asset. Signed with the
 * upload's own `timestamp`, so asking again returns the same signature and never extends how
 * long the upload may happen. `overwrite=false`: an asset already at this public id is never
 * replaced.
 */
export function signedUpload(config, { publicId, resourceType, timestamp }) {
  const params = { overwrite: 'false', public_id: publicId, timestamp: seconds(timestamp), type: 'private' };
  return {
    url: api(config, `${resourceType}/upload`),
    fields: { ...params, api_key: config.apiKey, signature: sign(params, config.apiSecret) },
  };
}

async function call(config, what, url, init) {
  let response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(config.timeoutMs ?? TIMEOUT_MS) });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    throw new CloudinaryError(`${what}: ${timedOut ? 'Cloudinary did not answer in time' : 'Cloudinary could not be reached'}.`, { retryable: true });
  }
  let body = null;
  try { body = await response.json(); } catch { /* not JSON */ }
  return { status: response.status, body, what };
}

function failed({ status, what }) {
  return new CloudinaryError(`${what}: Cloudinary answered ${status}.`, { status, retryable: status === 429 || status >= 500 });
}

/**
 * The asset's details from the Admin API (bytes, format, resource_type, type, public_id, width,
 * height), or null when there is no such asset.
 */
export async function findAsset(config, { resourceType, publicId }) {
  const auth = Buffer.from(`${config.apiKey}:${config.apiSecret}`).toString('base64');
  const answer = await call(config, 'Checking the upload', api(config, `resources/${resourceType}/private/${idPath(publicId)}`), {
    headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
  });
  if (answer.status === 404) return null;
  if (answer.status !== 200 || !answer.body || typeof answer.body !== 'object') throw failed(answer);
  return answer.body;
}

/**
 * Deletes the asset (and its cached copies). Resolves with 'ok' or 'not found'; both mean it is
 * gone, so a repeated delete is harmless.
 */
export async function destroyAsset(config, { resourceType, publicId }) {
  const params = { invalidate: 'true', public_id: publicId, timestamp: seconds(new Date()), type: 'private' };
  const form = new URLSearchParams({ ...params, api_key: config.apiKey, signature: sign(params, config.apiSecret) });
  const answer = await call(config, 'Deleting the file', api(config, `${resourceType}/destroy`), {
    method: 'POST', body: form, headers: { Accept: 'application/json' },
  });
  // Cloudinary answers "not found" with 200, or 404 for an unknown resource type.
  if (answer.status === 404) return 'not found';
  const result = answer.body?.result;
  if (answer.status !== 200 || !['ok', 'not found'].includes(result)) throw failed(answer);
  return result;
}

/**
 * A signed link that downloads the private asset until `expiresAt` (Cloudinary's download
 * endpoint, as the SDKs' private_download_url builds it). `attachment` asks the browser to save
 * it rather than show it. Raw files keep their extension in the public id, so no format is sent.
 */
export function downloadUrl(config, { resourceType, publicId, format, attachment, expiresAt, now = new Date() }) {
  const params = {
    attachment: attachment ? 'true' : undefined,
    expires_at: seconds(expiresAt),
    format: resourceType === 'raw' ? undefined : format,
    public_id: publicId,
    timestamp: seconds(now),
    type: 'private',
  };
  const query = new URLSearchParams(Object.entries(params).filter(([, v]) => present(v)).map(([k, v]) => [k, String(v)]));
  query.set('api_key', config.apiKey);
  query.set('signature', sign(params, config.apiSecret));
  return `${api(config, `${resourceType}/download`)}?${query}`;
}
