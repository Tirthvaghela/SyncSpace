// EXTERNAL-SERVICE CHECK against the real Cloudinary. Not part of `npm test`; it needs a real
// Cloudinary account and uses a little of its quota. It runs the same REST calls SyncSpace makes
// (src/services/cloudinary.js): a signed private upload of an image and of a raw file, the
// Admin API lookup used to confirm uploads, a signed expiring download link, and destroy, then
// checks each file is gone. Everything it uploads goes under syncspace-external-check/ and is
// deleted before it ends, even after a failure.
//
//   cd server
//   CLOUDINARY_CLOUD_NAME=... CLOUDINARY_API_KEY=... CLOUDINARY_API_SECRET=... node tests/external/cloudinary.live.mjs
//
// Without those three settings in the environment it says so and exits 0 without calling
// anything. Values are never printed.
import { randomBytes } from 'node:crypto';
import { destroyAsset, downloadUrl, findAsset, signedUpload } from '../../src/services/cloudinary.js';

const names = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'];
if (!names.every((n) => process.env[n]?.trim())) {
  console.log(`Skipped: set ${names.join(', ')} in the environment to check the real Cloudinary.`);
  process.exit(0);
}
const config = {
  cloudName: process.env.CLOUDINARY_CLOUD_NAME.trim(), apiKey: process.env.CLOUDINARY_API_KEY.trim(), apiSecret: process.env.CLOUDINARY_API_SECRET.trim(),
  apiBase: 'https://api.cloudinary.com', timeoutMs: 20_000,
};
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000005000172a3e2c00000000049454e44ae426082', 'hex');
const TEXT = Buffer.from('SyncSpace external check\n');
const PNG_SIGNATURE = PNG.subarray(0, 8);
const check = (ok, what) => { if (!ok) throw new Error(`Failed: ${what}`); console.log(`ok   ${what}`); };
// Cloudinary may re-encode an image on upload (the 69-byte PNG here is stored as 68 bytes), so an
// image is checked by being a non-empty file of its format; a raw file must come back byte for byte.
const isImage = (c) => c.resourceType === 'image';

async function upload(publicId, resourceType, data, name) {
  const { url, fields } = signedUpload(config, { publicId, resourceType, timestamp: new Date() });
  const form = new FormData();
  Object.entries(fields).forEach(([k, v]) => form.append(k, String(v)));
  form.append('file', new Blob([data]), name);
  const response = await fetch(url, { method: 'POST', body: form });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

const run = randomBytes(8).toString('hex');
const cases = [
  { resourceType: 'image', publicId: `syncspace-external-check/${run}/image`, data: PNG, name: 'check.png', format: 'png' },
  { resourceType: 'raw', publicId: `syncspace-external-check/${run}/notes.txt`, data: TEXT, name: 'notes.txt' },
];
let failed = false;
const renamed = []; // ids Cloudinary reported for the uppercase-extension uploads, for cleanup
try {
  for (const c of cases) {
    console.log(`-- ${c.resourceType}`);
    const uploaded = await upload(c.publicId, c.resourceType, c.data, c.name);
    check(uploaded.status === 200, `signed private upload accepted (HTTP ${uploaded.status})`);
    check(uploaded.body?.type === 'private' && uploaded.body?.public_id === c.publicId, 'stored as private at the signed public id');
    const forged = await upload(`${c.publicId}-other`, c.resourceType, c.data, c.name).catch(() => null);
    check(forged?.status === 200, 'a fresh signature for another id works (control)');
    await destroyAsset(config, { resourceType: c.resourceType, publicId: `${c.publicId}-other` });
    const asset = await findAsset(config, c);
    const sizeOk = isImage(c) ? Number.isInteger(asset?.bytes) && asset.bytes > 0 : asset?.bytes === c.data.length;
    check(asset && sizeOk && asset.resource_type === c.resourceType && asset.type === 'private', `Admin API reports bytes=${asset?.bytes} (uploaded ${c.data.length}), resource_type=${asset?.resource_type}, type=${asset?.type}`);
    if (c.format) check(asset.format === c.format, `Admin API reports format ${asset.format}`);
    const link = downloadUrl(config, { ...c, format: asset.format, attachment: false, expiresAt: new Date(Date.now() + 120_000) });
    const file = await fetch(link);
    const served = Buffer.from(await file.arrayBuffer());
    const contentOk = isImage(c)
      ? served.length > 0 && served.subarray(0, 8).equals(PNG_SIGNATURE) && served.includes(Buffer.from('IEND'))
      : served.equals(c.data);
    check(file.status === 200 && contentOk, isImage(c)
      ? `signed download link serves a PNG image (HTTP ${file.status}, ${served.length} bytes, ${file.headers.get('content-type')})`
      : `signed download link serves the exact file (HTTP ${file.status}, ${served.length} bytes)`);
    const expired = await fetch(downloadUrl(config, { ...c, format: asset.format, expiresAt: new Date(Date.now() - 60_000) }));
    check(expired.status !== 200, `an expired link is refused (HTTP ${expired.status})`);
    check(['ok'].includes(await destroyAsset(config, c)), 'destroy says ok');
    check(await findAsset(config, c) === null, 'gone afterwards');
    check(await destroyAsset(config, c) === 'not found', 'a repeated destroy says not found');
  }
  // Uppercase extension: SyncSpace sends a raw file under its own lowercase name ending in the
  // public id's extension (upload.fileName), so SCAN.PDF stays at the authorised id. Sent under
  // its own name, Cloudinary renames it to "….PDF", which is why the name is chosen by the server.
  console.log('-- raw, uppercase extension (SCAN.PDF)');
  const PDF = Buffer.from('%PDF-1.4\n% SyncSpace external check\n');
  const chosen = { resourceType: 'raw', publicId: `syncspace-external-check/${run}/scan.pdf` };
  const asChosen = await upload(chosen.publicId, 'raw', PDF, chosen.publicId.split('/').pop());
  if (asChosen.body?.public_id) renamed.push({ resourceType: 'raw', publicId: asChosen.body.public_id });
  check(asChosen.status === 200 && asChosen.body?.public_id === chosen.publicId, `sent under the server-chosen name, it is stored at the authorised id (${asChosen.body?.public_id})`);
  check(['ok'].includes(await destroyAsset(config, chosen)) && await findAsset(config, chosen) === null, 'deleted and gone');
  const own = { resourceType: 'raw', publicId: `syncspace-external-check/${run}/scan-own.pdf` };
  const asOwn = await upload(own.publicId, 'raw', PDF, 'SCAN.PDF');
  if (asOwn.body?.public_id) renamed.push({ resourceType: 'raw', publicId: asOwn.body.public_id });
  check(asOwn.status === 200 && asOwn.body?.public_id === own.publicId.replace(/\.pdf$/, '.PDF'), `sent as SCAN.PDF, Cloudinary renames it (${asOwn.body?.public_id})`);
  check(['ok'].includes(await destroyAsset(config, { resourceType: 'raw', publicId: asOwn.body.public_id })), 'deleted by the id Cloudinary returned');
  check(await findAsset(config, { resourceType: 'raw', publicId: asOwn.body.public_id }) === null, 'gone afterwards');

  // An upload whose fields were changed after signing must be refused.
  const { url, fields } = signedUpload(config, { publicId: `syncspace-external-check/${run}/signed`, resourceType: 'image', timestamp: new Date() });
  const form = new FormData();
  Object.entries({ ...fields, public_id: `syncspace-external-check/${run}/forged` }).forEach(([k, v]) => form.append(k, String(v)));
  form.append('file', new Blob([PNG]), 'x.png');
  const forged = await fetch(url, { method: 'POST', body: form });
  check(forged.status === 401 || forged.status === 400, `an upload with a changed public id is refused (HTTP ${forged.status})`);
} catch (error) {
  failed = true;
  console.error(error.message);
} finally {
  for (const c of cases) {
    for (const publicId of [c.publicId, `${c.publicId}-other`]) await destroyAsset(config, { resourceType: c.resourceType, publicId }).catch(() => {});
  }
  await destroyAsset(config, { resourceType: 'image', publicId: `syncspace-external-check/${run}/forged` }).catch(() => {});
  for (const asset of renamed) await destroyAsset(config, asset).catch(() => {});
}
console.log(failed ? 'External Cloudinary check FAILED.' : 'External Cloudinary check passed.');
process.exit(failed ? 1 : 0);
