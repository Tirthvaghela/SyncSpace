// A stand-in for Cloudinary's REST API over real HTTP, for tests that must not need a Cloudinary
// account (the attachment tests, and tests/e2e-real). It checks requests the way Cloudinary's
// documentation describes (https://cloudinary.com/documentation/authentication_signatures):
// signed uploads, destroys and download links, the one-hour signature validity, and Basic
// authentication on the Admin API. It reads images to report their format and size, as
// Cloudinary does, and refuses files that are not images on the image endpoint.
//
// It is a test double. Whether the real Cloudinary accepts SyncSpace's requests is checked
// separately (tests/external/cloudinary.live.mjs), with real credentials.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

export const FAKE = { cloudName: 'fake-cloud', apiKey: '123456789012345', apiSecret: 'fake-cloudinary-secret-for-tests' };

const sign = (params, secret) => createHash('sha1').update(`${Object.keys(params).filter((k) => params[k] !== '' && params[k] !== undefined).sort().map((k) => `${k}=${params[k]}`).join('&')}${secret}`).digest('hex');

// Format and size of an image, from its first bytes; null when it is not one Cloudinary would read.
function readImage(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { format: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length > 10 && buf.toString('latin1', 0, 6).startsWith('GIF8')) return { format: 'gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return { format: 'webp', width: 1, height: 1 };
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { format: 'jpg', width: 1, height: 1 };
  return null;
}

const CONTENT_TYPES = { png: 'image/png', gif: 'image/gif', webp: 'image/webp', jpg: 'image/jpeg', pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv' };

// Where the real Cloudinary stores a raw upload, as seen on the real service (2026-12-04):
// "case-pdf.pdf" sent as SCAN.PDF became "case-pdf.PDF"; "case-docx.docx" sent as x.doc became
// "case-docx.docx.doc"; "notes.txt-other" sent as notes.txt became "notes.txt-other.txt"; an id
// whose extension equals the file's, in the same case, is kept. Ids without any extension, and
// images, were not seen renamed, so they are kept as sent.
const extensionOf = (name) => /\.([^./]+)$/.exec(name)?.[1];
function storedRawId(publicId, fileName) {
  const sent = extensionOf(fileName ?? '');
  const own = extensionOf(publicId.split('/').pop());
  if (!sent || !own || own === sent) return publicId;
  if (own.toLowerCase() === sent.toLowerCase()) return `${publicId.slice(0, -own.length)}${sent}`;
  return `${publicId}.${sent}`;
}

/**
 * Starts the fake on a free port (or `port`). Resolves with
 * `{ url, config, assets, calls, failNext(n, status), hangNext(n), holdNext(), close() }`.
 * `config` is what useCloudinaryForTests takes. `assets` maps "resourceType:publicId" to the
 * stored asset; tests may add or change entries. `failNext` answers the next n API requests
 * with `status`; `hangNext` never answers them. `holdNext` keeps the next API request waiting
 * (already listed in `calls`) until the function it returns is called, then answers it normally.
 */
export async function startFakeCloudinary({ port = 0, timeoutMs = 400 } = {}) {
  const assets = new Map();
  const calls = [];
  let failing = { n: 0, status: 500 };
  let hanging = 0;
  let holding = null; // { release, released } for the next request, from holdNext
  const holds = new Set(); // release functions not yet called; close() calls them
  let closed = false;
  const pending = new Set();

  const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(body)); };
  const error = (res, status, message) => json(res, status, { error: { message } });
  // Lookups and deletes ignore case, as on the real service: "….pdf" found and deleted "….PDF".
  const findKey = (resourceType, publicId) => {
    const wanted = `${resourceType}:${publicId}`.toLowerCase();
    return [...assets.keys()].find((key) => key.toLowerCase() === wanted);
  };
  const signedOk = (fields) => {
    const { file, api_key: apiKey, resource_type: rt, cloud_name: cn, signature, ...params } = fields;
    if (apiKey !== FAKE.apiKey) return 'Invalid api_key';
    if (signature !== sign(params, FAKE.apiSecret)) return 'Invalid Signature';
    if (Math.abs(Date.now() / 1000 - Number(params.timestamp)) > 3600) return 'Stale request';
    return null;
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://fake');
    const parts = url.pathname.split('/').filter(Boolean); // v1_1, cloud, ...
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, GET', 'Access-Control-Allow-Headers': '*' });
      res.end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
    if (hanging > 0) { hanging -= 1; pending.add(res); return; }
    if (holding) {
      const { released } = holding;
      holding = null;
      await released;
      // Released by close(), or the client went away meanwhile: nobody to answer.
      if (closed || res.destroyed) return;
    }
    if (failing.n > 0) { failing.n -= 1; error(res, failing.status, 'Injected failure'); return; }
    if (parts[0] !== 'v1_1' || parts[1] !== FAKE.cloudName) { error(res, 404, 'Unknown cloud'); return; }

    // POST /v1_1/:cloud/:resource_type/upload (multipart, from the browser)
    if (req.method === 'POST' && parts[3] === 'upload') {
      const form = await new Request('http://fake', { method: 'POST', headers: { 'content-type': req.headers['content-type'] ?? '' }, body }).formData();
      const fields = Object.fromEntries([...form.entries()].filter(([, v]) => typeof v === 'string'));
      const file = form.get('file');
      const problem = signedOk({ ...fields, file: 'x' });
      if (problem) { error(res, 401, problem); return; }
      if (!file || typeof file === 'string') { error(res, 400, 'Missing required parameter - file'); return; }
      const data = Buffer.from(await file.arrayBuffer());
      const resourceType = parts[2];
      const image = readImage(data);
      if (resourceType === 'image' && !image) { error(res, 400, 'Invalid image file'); return; }
      const publicId = resourceType === 'raw' ? storedRawId(fields.public_id, file.name) : fields.public_id;
      const key = `${resourceType}:${publicId}`;
      if (assets.has(key) && fields.overwrite === 'false') { json(res, 200, { ...assets.get(key).info, existing: true }); return; }
      const info = {
        public_id: publicId, resource_type: resourceType, type: fields.type ?? 'upload', bytes: data.length, version: 1,
        ...(resourceType === 'image' ? image : {}),
      };
      assets.set(key, { info, data });
      json(res, 200, info);
      return;
    }
    // GET /v1_1/:cloud/resources/:resource_type/:type/:public_id (Admin API, Basic auth)
    if (req.method === 'GET' && parts[2] === 'resources') {
      const expected = `Basic ${Buffer.from(`${FAKE.apiKey}:${FAKE.apiSecret}`).toString('base64')}`;
      if (req.headers.authorization !== expected) { error(res, 401, 'Invalid credentials'); return; }
      const publicId = parts.slice(5).map(decodeURIComponent).join('/');
      const asset = assets.get(findKey(parts[3], publicId));
      if (!asset || asset.info.type !== parts[4]) { error(res, 404, `Resource not found - ${publicId}`); return; }
      json(res, 200, asset.info);
      return;
    }
    // POST /v1_1/:cloud/:resource_type/destroy (signed form)
    if (req.method === 'POST' && parts[3] === 'destroy') {
      const fields = Object.fromEntries(new URLSearchParams(body.toString()));
      const problem = signedOk(fields);
      if (problem) { error(res, 401, problem); return; }
      const key = findKey(parts[2], fields.public_id);
      const asset = assets.get(key);
      if (!asset || asset.info.type !== (fields.type ?? 'upload')) { json(res, 200, { result: 'not found' }); return; }
      assets.delete(key);
      json(res, 200, { result: 'ok' });
      return;
    }
    // GET /v1_1/:cloud/:resource_type/download?... (signed, expiring)
    if (req.method === 'GET' && parts[3] === 'download') {
      const query = Object.fromEntries(url.searchParams);
      const problem = signedOk(query);
      if (problem) { error(res, 401, problem); return; }
      if (Number(query.expires_at) < Date.now() / 1000) { error(res, 401, 'Expired'); return; }
      const asset = assets.get(`${parts[2]}:${query.public_id}`);
      if (!asset || asset.info.type !== (query.type ?? 'private')) { error(res, 404, 'Resource not found'); return; }
      const extension = asset.info.format ?? query.public_id.split('.').pop();
      res.writeHead(200, {
        'Content-Type': CONTENT_TYPES[extension] ?? 'application/octet-stream', 'Access-Control-Allow-Origin': '*',
        ...(query.attachment === 'true' && { 'Content-Disposition': 'attachment' }),
      });
      res.end(asset.data);
      return;
    }
    error(res, 404, 'Not found');
  }

  const server = createServer((req, res) => { handle(req, res).catch((e) => error(res, 500, e.message)); });
  await new Promise((resolve) => { server.listen(port, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    config: { ...FAKE, apiBase: url, timeoutMs },
    assets,
    calls,
    failNext(n, status = 500) { failing = { n, status }; },
    hangNext(n) { hanging = n; },
    // Holds one request only; the server goes on answering every other one meanwhile. Calling
    // the returned function more than once is harmless, and close() releases whatever is held.
    holdNext() {
      let resolve;
      const released = new Promise((done) => { resolve = done; });
      const release = () => { holds.delete(release); resolve(); };
      holds.add(release);
      holding = { released };
      return release;
    },
    async close() {
      closed = true;
      for (const release of [...holds]) release();
      for (const res of pending) res.destroy();
      server.closeAllConnections();
      await new Promise((resolve) => { server.close(resolve); });
    },
  };
}

/**
 * Uploads `data` as a browser would: the signed fields from the server plus the file, sent under
 * the server's `upload.fileName` as the client does, unless `name` says otherwise.
 */
export async function browserUpload(upload, data, { name = upload.fileName ?? 'file', resourceType } = {}) {
  const form = new FormData();
  for (const [key, value] of Object.entries(upload.fields)) form.append(key, String(value));
  form.append('file', new Blob([data]), name);
  const url = resourceType ? upload.url.replace(/\/(image|raw|video)\/upload$/, `/${resourceType}/upload`) : upload.url;
  const response = await fetch(url, { method: 'POST', body: form });
  return { status: response.status, body: await response.json() };
}

// A real 1x1 PNG, and bytes that are not an image.
export const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000005000172a3e2c00000000049454e44ae426082', 'hex');
export const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
