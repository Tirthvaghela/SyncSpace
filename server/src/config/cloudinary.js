import { env } from './env.js';

// Cloudinary settings for file attachments (agreed with Manish): CLOUDINARY_CLOUD_NAME,
// CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET. They are optional: without them the server runs
// and the attachment endpoints answer 503. Setting only some of them is a mistake and stops the
// server at startup (src/server.js). Messages name a setting, never its value. The secret stays
// on the server: browsers only ever receive signatures made with it.

export const CLOUDINARY_API = 'https://api.cloudinary.com';
const NAMES = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'];
let override; // tests only (useCloudinaryForTests)
let cached;

/**
 * The Cloudinary settings from `source`: `{ cloudName, apiKey, apiSecret, apiBase, folder }`, or
 * null when none is set. Throws when only some are set or the cloud name is unusable.
 */
export function readCloudinaryConfig(source = process.env, nodeEnv = env.nodeEnv) {
  const values = NAMES.map((name) => (typeof source[name] === 'string' ? source[name].trim() : ''));
  if (values.every((v) => !v)) return null;
  const missing = NAMES.filter((_, i) => !values[i]);
  if (missing.length) throw new Error(`${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not set. Set all three CLOUDINARY_* settings for file attachments, or none to turn attachments off.`);
  const [cloudName, apiKey, apiSecret] = values;
  // It becomes part of every Cloudinary URL.
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(cloudName)) throw new Error('CLOUDINARY_CLOUD_NAME must be your Cloudinary cloud name (letters, digits, - and _).');
  return { cloudName, apiKey, apiSecret, apiBase: CLOUDINARY_API, folder: `syncspace-${nodeEnv}` };
}

/** The settings in use, or null when attachments are off. */
export function cloudinaryConfig() {
  if (override !== undefined) return override;
  cached ??= { value: readCloudinaryConfig() };
  return cached.value;
}

/** Tests only: replace the settings (null turns attachments off; undefined restores them). */
export function useCloudinaryForTests(config) {
  override = config === undefined ? undefined : config && { folder: 'syncspace-test', apiBase: CLOUDINARY_API, ...config };
}
