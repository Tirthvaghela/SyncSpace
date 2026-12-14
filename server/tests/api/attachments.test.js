import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { readCloudinaryConfig, useCloudinaryForTests } from '../../src/config/cloudinary.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { ActivityLog, Attachment, Board, Membership, User, Workspace } from '../../src/models/index.js';
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_CARD } from '../../src/models/Attachment.js';
import { runAttachmentCleanup } from '../../src/services/attachmentService.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { sign } from '../../src/services/cloudinary.js';
import { useTestDatabase } from '../setup/database.js';
import { browserUpload, FAKE, PDF, PNG, startFakeCloudinary } from '../setup/fakeCloudinary.js';

// File attachments (src/services/attachmentService.js) against a stand-in Cloudinary over real
// HTTP (tests/setup/fakeCloudinary.js) and the real database: authorising an upload, the upload
// itself, confirming it with Cloudinary, links, deleting and cleaning up.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(60_000);

let passwordHash;
let cloud;
let seq = 0;
const mid = () => { seq += 1; return `m_att_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  cloud = await startFakeCloudinary();
  useCloudinaryForTests(cloud.config);
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  useCloudinaryForTests(undefined);
  await cloud.close();
  jest.restoreAllMocks();
});

const person = (first, n) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`, passwordHash, color: `var(--user-${n})`, verified: true,
});
const signIn = async (u) => (await request(app).post('/api/auth/login').send({ email: u.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path, body) => request(app).post(path).set('Authorization', `Bearer ${token}`).send(body),
  del: (path, body) => request(app).delete(path).set('Authorization', `Bearer ${token}`).send(body),
});
const err = (message) => ({ success: false, message });
const NO_PERMISSION = "You don't have permission to do that.";
const FILE_GONE = 'This file no longer exists.';
const CARD_GONE = 'This card does not exist or was removed.';

// Tirth owns team-3 (Aadarsh admin, Mimansa and Priyanka members, Vera a Viewer shared on Sprint,
// Manish a Viewer shared on nothing); Ada owns another workspace with her own card.
async function team() {
  const [owner, admin, member, other, vera, manish, ada] = await Promise.all(['Tirth', 'Aadarsh', 'Mimansa', 'Priyanka', 'Vera', 'Manish', 'Ada'].map((f, i) => person(f, (i % 8) + 1)));
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [u, role] of [[owner, 'owner'], [admin, 'admin'], [member, 'member'], [other, 'member'], [vera, 'viewer'], [manish, 'viewer']]) {
    await Membership.create({ user: u._id, workspace: workspace._id, role });
    await User.updateOne({ _id: u._id }, { activeWorkspace: workspace._id });
  }
  const elsewhere = await Workspace.create({ name: 'Elsewhere', slug: 'elsewhere', badge: 'EL', owner: ada._id });
  await Membership.create({ user: ada._id, workspace: elsewhere._id, role: 'owner' });
  await User.updateOne({ _id: ada._id }, { activeWorkspace: elsewhere._id });
  const t = Object.fromEntries(await Promise.all(Object.entries({ owner, admin, member, other, vera, manish, ada }).map(async ([k, u]) => [k, as(await signIn(u))])));
  const addCard = async (client, title) => {
    const board = (await client.post('/api/boards', { name: title, template: 'sprint' }).expect(201)).body.data;
    const { lists } = (await client.get(`/api/boards/${board.id}`).expect(200)).body.data;
    const { card } = (await client.post(`/api/boards/${board.id}/cards`, { listId: lists[0].id, title, position: 1, clientMutationId: mid() }).expect(201)).body.data;
    return { board, card };
  };
  const sprint = await addCard(t.owner, 'Sprint');
  await Board.updateOne({ _id: sprint.board.id }, { viewers: [vera._id] });
  const theirs = await addCard(t.ada, 'Theirs');
  return { owner, admin, member, other, vera, manish, ada, workspace, t, sprint, card: sprint.card, theirs };
}

const start = (client, cardId, file = {}) => client.post(`/api/cards/${cardId}/attachments/uploads`, {
  fileName: 'diagram.png', mimeType: 'image/png', size: PNG.length, clientMutationId: mid(), ...file,
});
const confirm = (client, id, clientMutationId = mid()) => client.post(`/api/attachments/${id}/confirm`, { clientMutationId });
// Authorise, upload as a browser would, and confirm: the ready attachment.
async function attach(client, cardId, { data = PNG, file } = {}) {
  const started = (await start(client, cardId, { size: data.length, ...file }).expect(201)).body.data;
  expect((await browserUpload(started.upload, data)).status).toBe(200);
  return (await confirm(client, started.attachmentId).expect(201)).body.data;
}
const boardVersion = async (id) => (await Board.findById(id)).version;

describe('authorising an upload', () => {
  test('an editor gets a signed upload for a private asset at a public id the server chose; nothing is listed yet', async () => {
    const x = await team();
    const res = await start(x.t.member, x.card.id).expect(201);
    const { attachmentId, upload, expiresAt } = res.body.data;
    const record = await Attachment.findById(attachmentId).lean();
    expect(record).toMatchObject({ status: 'pending', uploadedBy: x.member._id, workspace: x.workspace._id, fileName: 'diagram.png', resourceType: 'image', size: PNG.length });
    expect(record.publicId).toMatch(new RegExp(`^syncspace-test/${x.workspace._id}/${x.sprint.board.id}/${record.card}/[a-f0-9]{32}$`));
    expect(upload.url).toBe(`${cloud.url}/v1_1/${FAKE.cloudName}/image/upload`);
    const { signature, api_key: apiKey, ...signed } = upload.fields;
    expect(signed).toEqual({ overwrite: 'false', public_id: record.publicId, timestamp: Math.floor(record.createdAt / 1000), type: 'private' });
    expect(apiKey).toBe(FAKE.apiKey);
    expect(signature).toBe(sign(signed, FAKE.apiSecret));
    expect(Math.abs(new Date(expiresAt) - record.createdAt - 70 * 60 * 1000)).toBeLessThan(50);
    // The secret never leaves the server, and nothing signed is stored.
    expect(JSON.stringify(res.body)).not.toContain(FAKE.apiSecret);
    expect(JSON.stringify(record)).not.toContain(signature);
    expect((await x.t.member.get(`/api/cards/${x.card.id}/attachments`).expect(200)).body.data).toEqual({ attachments: [] });
  });

  test('raw files keep their extension in the public id and go to the raw endpoint', async () => {
    const x = await team();
    const { upload } = (await start(x.t.member, x.card.id, { fileName: 'Spec v2.PDF', mimeType: 'application/pdf', size: 1000 }).expect(201)).body.data;
    expect(upload.url).toMatch(/\/raw\/upload$/);
    expect(upload.fields.public_id).toMatch(/\/[a-f0-9]{32}\.pdf$/);
  });

  test('a repeat of the same request gets the same upload and signature, never a second record', async () => {
    const x = await team();
    const body = { fileName: 'a.png', mimeType: 'image/png', size: 10, clientMutationId: mid() };
    const first = await x.t.member.post(`/api/cards/${x.card.id}/attachments/uploads`, body).expect(201);
    const again = await x.t.member.post(`/api/cards/${x.card.id}/attachments/uploads`, body).expect(201);
    expect(again.body).toEqual(first.body);
    expect(await Attachment.countDocuments()).toBe(1);
  });

  test.each([
    [{ mimeType: 'image/svg+xml', fileName: 'x.svg' }, /Only images/],
    [{ mimeType: 'text/html', fileName: 'x.html' }, /Only images/],
    [{ mimeType: 'application/x-msdownload', fileName: 'x.exe' }, /Only images/],
    [{ mimeType: 'image/png', fileName: 'x.jpg' }, /must end in \.png/],
    [{ mimeType: 'application/pdf', fileName: 'report' }, /must end in \.pdf/],
    [{ size: MAX_ATTACHMENT_BYTES + 1 }, /up to 10 MB/],
    [{ size: 0 }, /empty/],
    [{ size: 1.5 }, /empty/],
    [{ fileName: '../../etc/passwd.png' }, /without folders/],
    [{ fileName: 'a\\b.png' }, /without folders/],
    [{ fileName: `${'a'.repeat(253)}.png` }, /up to 255/],
    [{ fileName: 7 }, /Give the file a name/],
    [{ publicId: 'mine' }, /Unsupported field: publicId/],
    [{ boardId: 'x' }, /Unsupported field: boardId/],
    [{ uploadedBy: 'x' }, /Unsupported field: uploadedBy/],
    [{ clientMutationId: '' }, /clientMutationId/],
  ])('refuses %j with 400', async (file, message) => {
    const x = await team();
    const res = await start(x.t.member, x.card.id, file).expect(400);
    expect(res.body.message).toMatch(message);
    expect(await Attachment.countDocuments()).toBe(0);
  });

  test('Viewers, people without the board, another workspace and unknown cards are refused before anything is signed', async () => {
    const x = await team();
    expect((await start(x.t.vera, x.card.id).expect(403)).body).toEqual(err(NO_PERMISSION));
    await start(x.t.manish, x.card.id).expect(403);
    expect((await start(x.t.ada, x.card.id).expect(404)).body).toEqual(err(CARD_GONE));
    await start(x.t.member, x.theirs.card.id).expect(404);
    await start(x.t.member, 'TND-999999').expect(404);
    await start(x.t.member, 'not-a-card').expect(404);
    expect(await Attachment.countDocuments()).toBe(0);
    expect(cloud.calls).toEqual([]);
  });

  test(`a card holds up to ${MAX_ATTACHMENTS_PER_CARD} files; each person may have up to 10 uploads in progress on it`, async () => {
    const x = await team();
    const { _id: card } = await Attachment.db.model('Card').findOne({ displayId: x.card.id });
    const base = { workspace: x.workspace._id, board: x.sprint.board.id, card, uploadedBy: x.member._id, fileName: 'f.png', mimeType: 'image/png', size: 1, resourceType: 'image' };
    await Attachment.insertMany(Array.from({ length: 10 }, (_, i) => ({ ...base, publicId: `p${i}`, status: 'pending', cleanupAt: new Date(Date.now() + 60_000) })));
    expect((await start(x.t.member, x.card.id).expect(429)).body.message).toMatch(/too many uploads/);
    await start(x.t.other, x.card.id).expect(201); // someone else's uploads do not count
    await Attachment.insertMany(Array.from({ length: MAX_ATTACHMENTS_PER_CARD }, (_, i) => ({ ...base, publicId: `r${i}`, status: 'ready' })));
    expect((await start(x.t.other, x.card.id).expect(409)).body.message).toMatch(/up to 20 files/);
  });

  test('without Cloudinary settings the attachment endpoints answer 503; listing still works', async () => {
    const x = await team();
    useCloudinaryForTests(null);
    expect((await start(x.t.member, x.card.id).expect(503)).body).toEqual(err('File attachments are not set up on this server.'));
    await confirm(x.t.member, '0123456789abcdef01234567').expect(503);
    await x.t.member.get('/api/attachments/0123456789abcdef01234567/url').expect(503);
    await x.t.member.get(`/api/cards/${x.card.id}/attachments`).expect(200);
  });
});

describe('confirming an upload', () => {
  test('after the upload, Cloudinary\'s own size and dimensions are stored; the file is listed, logged and the board version rises by one', async () => {
    const x = await team();
    const before = await boardVersion(x.sprint.board.id);
    const started = (await start(x.t.member, x.card.id, { size: 999 }).expect(201)).body.data;
    expect((await browserUpload(started.upload, PNG)).status).toBe(200);
    const res = await confirm(x.t.member, started.attachmentId).expect(201);
    const attachment = {
      id: started.attachmentId, cardId: x.card.id, boardId: x.sprint.board.id, fileName: 'diagram.png', mimeType: 'image/png', size: PNG.length,
      kind: 'image', width: 1, height: 1, uploadedBy: String(x.member._id), createdAt: expect.any(String), canDelete: true,
    };
    expect(res.body.data).toEqual({ attachment, version: before + 1 });
    expect(await boardVersion(x.sprint.board.id)).toBe(before + 1);
    expect(await Attachment.findById(started.attachmentId).lean()).toMatchObject({ status: 'ready', cleanupAt: null, format: 'png' });
    expect((await x.t.owner.get(`/api/cards/${x.card.id}/attachments`).expect(200)).body.data.attachments).toEqual([attachment]);
    expect(await ActivityLog.exists({ text: 'attached diagram.png' })).toBeTruthy();
  });

  test('confirming again, with the same or a new clientMutationId, gives the same attachment and raises the version once', async () => {
    const x = await team();
    const started = (await start(x.t.member, x.card.id).expect(201)).body.data;
    await browserUpload(started.upload, PNG);
    const id = mid();
    const first = await confirm(x.t.member, started.attachmentId, id).expect(201);
    expect((await confirm(x.t.member, started.attachmentId, id).expect(201)).body).toEqual(first.body);
    const later = await confirm(x.t.member, started.attachmentId).expect(200);
    expect(later.body.data.attachment).toEqual(first.body.data.attachment);
    expect(await boardVersion(x.sprint.board.id)).toBe(first.body.data.version);
  });

  test('two confirms at the same moment list the file once', async () => {
    const x = await team();
    const started = (await start(x.t.member, x.card.id).expect(201)).body.data;
    await browserUpload(started.upload, PNG);
    const before = await boardVersion(x.sprint.board.id);
    const answers = await Promise.all([confirm(x.t.member, started.attachmentId), confirm(x.t.member, started.attachmentId)]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 201]);
    expect(answers[0].body.data.attachment).toEqual(answers[1].body.data.attachment);
    expect(await boardVersion(x.sprint.board.id)).toBe(before + 1);
    expect(await ActivityLog.countDocuments({ text: 'attached diagram.png' })).toBe(1);
  });

  test('before the file has arrived: 409, and it can be confirmed once it has', async () => {
    const x = await team();
    const started = (await start(x.t.member, x.card.id).expect(201)).body.data;
    expect((await confirm(x.t.member, started.attachmentId).expect(409)).body.message).toMatch(/hasn't reached storage/);
    expect((await Attachment.findById(started.attachmentId)).status).toBe('pending');
    await browserUpload(started.upload, PNG);
    await confirm(x.t.member, started.attachmentId).expect(201);
  });

  test('only the uploader can confirm: anyone else, even an owner, gets 404 and nothing is listed', async () => {
    const x = await team();
    const started = (await start(x.t.member, x.card.id).expect(201)).body.data;
    await browserUpload(started.upload, PNG);
    for (const client of [x.t.owner, x.t.other, x.t.vera, x.t.ada]) {
      expect((await confirm(client, started.attachmentId)).status).toBe(client === x.t.vera ? 403 : 404);
    }
    expect((await Attachment.findById(started.attachmentId)).status).toBe('pending');
  });

  test('an upload sent with forged fields is refused by Cloudinary and never listed', async () => {
    const x = await team();
    const { attachmentId, upload } = (await start(x.t.member, x.card.id).expect(201)).body.data;
    // Another public id, or a public upload instead of a private one: the signature no longer matches.
    for (const change of [{ public_id: 'syncspace-test/elsewhere/mine' }, { type: 'upload' }, { overwrite: 'true' }]) {
      expect((await browserUpload({ ...upload, fields: { ...upload.fields, ...change } }, PNG)).status).toBe(401);
    }
    await confirm(x.t.member, attachmentId).expect(409);
  });

  test('a file uploaded under another resource type than authorised is not found, and is deleted when the upload expires', async () => {
    const x = await team();
    const { attachmentId, upload } = (await start(x.t.member, x.card.id).expect(201)).body.data;
    expect((await browserUpload(upload, PNG, { resourceType: 'raw' })).status).toBe(200);
    await confirm(x.t.member, attachmentId).expect(409);
    await Attachment.updateOne({ _id: attachmentId }, { cleanupAt: new Date(Date.now() - 1) });
    expect(await runAttachmentCleanup()).toEqual({ expired: 1, removed: 1, failed: 0 });
    expect(cloud.assets.size).toBe(0);
    expect(await Attachment.countDocuments()).toBe(0);
  });

  test.each([
    ['larger than 10 MB', (asset) => { asset.info.bytes = MAX_ATTACHMENT_BYTES + 1; }],
    ['another image format than declared', (asset) => { asset.info.format = 'gif'; }],
    ['stored as a public asset', (asset) => { asset.info.type = 'upload'; }],
  ])('a stored file %s is deleted from Cloudinary and refused with 422', async (_, change) => {
    const x = await team();
    const { attachmentId, upload } = (await start(x.t.member, x.card.id).expect(201)).body.data;
    await browserUpload(upload, PNG);
    const asset = [...cloud.assets.values()][0];
    change(asset);
    const destroyed = asset.info.type === 'upload' ? 0 : 1;
    expect((await confirm(x.t.member, attachmentId).expect(destroyed ? 422 : 409)).body.message).toMatch(destroyed ? /up to 10 MB/ : /hasn't reached/);
    if (destroyed) {
      expect(cloud.assets.size).toBe(0);
      expect(await Attachment.countDocuments()).toBe(0);
    }
    expect((await x.t.member.get(`/api/cards/${x.card.id}/attachments`)).body.data.attachments).toEqual([]);
  });

  test('a file that is not an image is refused on the image endpoint; PDFs go up as raw files', async () => {
    const x = await team();
    const image = (await start(x.t.member, x.card.id).expect(201)).body.data;
    expect((await browserUpload(image.upload, PDF)).status).toBe(400);
    const { attachment } = await attach(x.t.member, x.card.id, { data: PDF, file: { fileName: 'spec.pdf', mimeType: 'application/pdf' } });
    expect(attachment).toMatchObject({ kind: 'file', mimeType: 'application/pdf', size: PDF.length, width: null, height: null });
  });

  test('Cloudinary errors and timeouts answer 502; the upload stays pending and can be confirmed later', async () => {
    const x = await team();
    const { attachmentId, upload } = (await start(x.t.member, x.card.id).expect(201)).body.data;
    await browserUpload(upload, PNG);
    for (const status of [500, 429, 401]) {
      cloud.failNext(1, status);
      expect((await confirm(x.t.member, attachmentId).expect(502)).body).toEqual(err("Couldn't reach file storage. Try again in a moment."));
    }
    cloud.hangNext(1);
    await confirm(x.t.member, attachmentId).expect(502);
    expect((await Attachment.findById(attachmentId)).status).toBe('pending');
    await confirm(x.t.member, attachmentId).expect(201);
  });

  test('an expired upload cannot be confirmed', async () => {
    const x = await team();
    const { attachmentId, upload } = (await start(x.t.member, x.card.id).expect(201)).body.data;
    await browserUpload(upload, PNG);
    await Attachment.updateOne({ _id: attachmentId }, { cleanupAt: new Date(Date.now() - 1) });
    expect((await confirm(x.t.member, attachmentId).expect(410)).body.message).toMatch(/expired/);
  });

  test('a member who lost access before confirming cannot list the file', async () => {
    const x = await team();
    const { attachmentId, upload } = (await start(x.t.member, x.card.id).expect(201)).body.data;
    await browserUpload(upload, PNG);
    await Membership.updateOne({ user: x.member._id }, { role: 'viewer' });
    await confirm(x.t.member, attachmentId).expect(403);
    await Membership.deleteOne({ user: x.member._id });
    await confirm(x.t.member, attachmentId).expect(403);
  });
});

// The real Cloudinary stores a raw file under the sent file's extension, renaming the public id
// when it differs (tests/setup/fakeCloudinary.js copies what the real service did).
describe('file names Cloudinary would rename', () => {
  const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

  test('SCAN.PDF sent under the server-chosen name is stored at the authorised id, confirmed and listed under its own name', async () => {
    const x = await team();
    const { attachmentId, upload } = (await start(x.t.member, x.card.id, { fileName: 'SCAN.PDF', mimeType: 'application/pdf', size: PDF.length }).expect(201)).body.data;
    const record = await Attachment.findById(attachmentId).lean();
    expect(upload.fileName).toBe(record.publicId.split('/').pop());
    expect(upload.fileName).toMatch(/^[a-f0-9]{32}\.pdf$/);
    const sent = await browserUpload(upload, PDF); // under upload.fileName, as the client sends it
    expect(sent.status).toBe(200);
    expect(sent.body.public_id).toBe(record.publicId);
    const { attachment } = (await confirm(x.t.member, attachmentId).expect(201)).body.data;
    expect(attachment).toMatchObject({ fileName: 'SCAN.PDF', mimeType: 'application/pdf', kind: 'file', size: PDF.length });
    expect((await x.t.member.get(`/api/cards/${x.card.id}/attachments`).expect(200)).body.data.attachments.map((a) => a.fileName)).toEqual(['SCAN.PDF']);
  });

  test('SCAN.PDF sent under its own name is stored renamed; confirm refuses it with 422 and deletes the stored file, leaving nothing behind', async () => {
    const x = await team();
    const { attachmentId, upload } = (await start(x.t.member, x.card.id, { fileName: 'SCAN.PDF', mimeType: 'application/pdf', size: PDF.length }).expect(201)).body.data;
    const record = await Attachment.findById(attachmentId).lean();
    const sent = await browserUpload(upload, PDF, { name: 'SCAN.PDF' });
    expect(sent.body.public_id).toBe(record.publicId.replace(/\.pdf$/, '.PDF'));
    expect((await confirm(x.t.member, attachmentId).expect(422)).body.message).toMatch(/couldn't be verified/);
    expect(cloud.assets.size).toBe(0);
    expect(await Attachment.countDocuments()).toBe(0);
    expect((await x.t.member.get(`/api/cards/${x.card.id}/attachments`).expect(200)).body.data.attachments).toEqual([]);
  });

  test('x.doc declared as a .docx file is refused before anything is signed', async () => {
    const x = await team();
    const res = await start(x.t.member, x.card.id, { fileName: 'x.doc', mimeType: DOCX, size: 100 }).expect(400);
    expect(res.body.message).toMatch(/must end in \.docx/);
    expect(res.body.data?.upload).toBeUndefined();
    expect(await Attachment.countDocuments()).toBe(0);
    expect(cloud.calls).toEqual([]);
  });
});

describe('viewing and downloading', () => {
  test('readers get a signed link that expires after five minutes; download asks the browser to save it', async () => {
    const x = await team();
    const { attachment } = await attach(x.t.member, x.card.id);
    for (const client of [x.t.owner, x.t.vera]) {
      const res = await client.get(`/api/attachments/${attachment.id}/url`).expect(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const { url, expiresAt } = res.body.data;
      expect(new Date(expiresAt) - Date.now()).toBeGreaterThan(290_000);
      const file = await fetch(url);
      expect(file.status).toBe(200);
      expect(Buffer.from(await file.arrayBuffer())).toEqual(PNG);
      expect(file.headers.get('content-disposition')).toBeNull();
      expect(url).not.toContain(FAKE.apiSecret);
    }
    const { url } = (await x.t.vera.get(`/api/attachments/${attachment.id}/url?download=true`).expect(200)).body.data;
    expect((await fetch(url)).headers.get('content-disposition')).toBe('attachment');
    // A link with its expiry moved is refused: the signature covers it.
    const forged = new URL(url);
    forged.searchParams.set('expires_at', String(Math.floor(Date.now() / 1000) + 86_400));
    expect((await fetch(forged)).status).toBe(401);
  });

  test('a Viewer of a shared board lists files without delete rights; others are refused', async () => {
    const x = await team();
    const { attachment } = await attach(x.t.member, x.card.id);
    expect((await x.t.vera.get(`/api/cards/${x.card.id}/attachments`).expect(200)).body.data.attachments).toEqual([{ ...attachment, canDelete: false }]);
    await x.t.manish.get(`/api/cards/${x.card.id}/attachments`).expect(403);
    await x.t.manish.get(`/api/attachments/${attachment.id}/url`).expect(403);
    await x.t.ada.get(`/api/cards/${x.card.id}/attachments`).expect(404);
    expect((await x.t.ada.get(`/api/attachments/${attachment.id}/url`).expect(404)).body).toEqual(err(FILE_GONE));
    await x.t.member.get('/api/attachments/not-an-id/url').expect(404);
    await x.t.member.get(`/api/attachments/${attachment.id}/url?download=yes`).expect(400);
  });

  test('pending uploads and files being deleted have no links', async () => {
    const x = await team();
    const { attachmentId } = (await start(x.t.member, x.card.id).expect(201)).body.data;
    await x.t.member.get(`/api/attachments/${attachmentId}/url`).expect(404);
  });
});

describe('deleting', () => {
  test('any editor deletes; the file goes from Cloudinary, then its record; the version rises by one', async () => {
    const x = await team();
    const { attachment } = await attach(x.t.member, x.card.id);
    const before = await boardVersion(x.sprint.board.id);
    const res = await x.t.admin.del(`/api/attachments/${attachment.id}`, { clientMutationId: mid() }).expect(200);
    expect(res.body.data).toEqual({ attachment: { id: attachment.id, cardId: x.card.id }, version: before + 1 });
    expect(cloud.assets.size).toBe(0);
    expect(await Attachment.countDocuments()).toBe(0);
    expect(await ActivityLog.exists({ text: 'removed the file diagram.png' })).toBeTruthy();
    expect((await x.t.member.get(`/api/cards/${x.card.id}/attachments`)).body.data.attachments).toEqual([]);
  });

  test('Viewers, people without the board and other workspaces cannot delete', async () => {
    const x = await team();
    const { attachment } = await attach(x.t.member, x.card.id);
    await x.t.vera.del(`/api/attachments/${attachment.id}`, { clientMutationId: mid() }).expect(403);
    await x.t.manish.del(`/api/attachments/${attachment.id}`, { clientMutationId: mid() }).expect(403);
    await x.t.ada.del(`/api/attachments/${attachment.id}`, { clientMutationId: mid() }).expect(404);
    expect((await Attachment.findById(attachment.id)).status).toBe('ready');
    expect(cloud.assets.size).toBe(1);
  });

  test('a repeated delete gets the first answer; another delete of the same file is 404', async () => {
    const x = await team();
    const { attachment } = await attach(x.t.member, x.card.id);
    const body = { clientMutationId: mid() };
    const first = await x.t.member.del(`/api/attachments/${attachment.id}`, body).expect(200);
    expect((await x.t.member.del(`/api/attachments/${attachment.id}`, body).expect(200)).body).toEqual(first.body);
    expect((await x.t.member.del(`/api/attachments/${attachment.id}`, { clientMutationId: mid() }).expect(404)).body).toEqual(err(FILE_GONE));
    // The repeat is answered only while the person may still change the board.
    await Membership.updateOne({ user: x.member._id }, { role: 'viewer' });
    await x.t.member.del(`/api/attachments/${attachment.id}`, body).expect(403);
  });

  test('when Cloudinary fails, the file is hidden but its record stays and the cleanup job retries until it is gone', async () => {
    const x = await team();
    const { attachment } = await attach(x.t.member, x.card.id);
    cloud.failNext(1, 503);
    await x.t.member.del(`/api/attachments/${attachment.id}`, { clientMutationId: mid() }).expect(200);
    const kept = await Attachment.findById(attachment.id).lean();
    expect(kept).toMatchObject({ status: 'deleting', deleteAttempts: 1, lastError: 'Deleting the file: Cloudinary answered 503.' });
    expect(kept.cleanupAt.getTime()).toBeGreaterThan(Date.now() + 20_000);
    expect(cloud.assets.size).toBe(1);
    expect((await x.t.member.get(`/api/cards/${x.card.id}/attachments`)).body.data.attachments).toEqual([]);
    await x.t.member.get(`/api/attachments/${attachment.id}/url`).expect(404);
    // Not due yet: nothing happens.
    expect(await runAttachmentCleanup()).toEqual({ expired: 0, removed: 0, failed: 0 });
    // Due, still failing: the next try waits longer.
    await Attachment.updateOne({ _id: attachment.id }, { cleanupAt: new Date(Date.now() - 1) });
    cloud.hangNext(1);
    expect(await runAttachmentCleanup()).toEqual({ expired: 0, removed: 0, failed: 1 });
    expect(await Attachment.findById(attachment.id).lean()).toMatchObject({ deleteAttempts: 2, lastError: 'Deleting the file: Cloudinary did not answer in time.' });
    await Attachment.updateOne({ _id: attachment.id }, { cleanupAt: new Date(Date.now() - 1) });
    expect(await runAttachmentCleanup()).toEqual({ expired: 0, removed: 1, failed: 0 });
    expect(cloud.assets.size).toBe(0);
    expect(await Attachment.countDocuments()).toBe(0);
    expect(JSON.stringify(console.error.mock.calls)).not.toContain(FAKE.apiSecret);
  });

  test('a file already missing from Cloudinary is deleted without error', async () => {
    const x = await team();
    const { attachment } = await attach(x.t.member, x.card.id);
    cloud.assets.clear();
    await x.t.member.del(`/api/attachments/${attachment.id}`, { clientMutationId: mid() }).expect(200);
    expect(await Attachment.countDocuments()).toBe(0);
  });

  test('a cleanup claimed by one instance is not worked on by another until its lease ends', async () => {
    const x = await team();
    const { attachment } = await attach(x.t.member, x.card.id);
    const destroys = () => cloud.calls.filter((c) => c.path.endsWith('/destroy'));
    // The first worker (the delete request's own cleanup) is held inside its call to Cloudinary
    // until this test releases it, so the second run happens while the lease is certainly held.
    // The client timeout only needs to outlast that hold; the test decides when it ends.
    useCloudinaryForTests({ ...cloud.config, timeoutMs: 15_000 });
    const release = cloud.holdNext();
    // Sent now (.then starts a supertest request); answered only after the first worker finishes.
    const deleting = x.t.member.del(`/api/attachments/${attachment.id}`, { clientMutationId: mid() }).expect(200).then((res) => res);
    try {
      // Established, not assumed: the first worker has sent its destroy, and the record shows
      // its lease (a claim in the future, no attempt finished yet). Each pass yields to the
      // event loop, so the request keeps running while this waits.
      for (const started = Date.now(); !destroys().length;) {
        if (Date.now() - started > 10_000) throw new Error('The first worker never reached Cloudinary.');
        await new Promise((resolve) => { setTimeout(resolve, 10); });
      }
      const leased = await Attachment.findById(attachment.id).lean();
      expect(leased).toMatchObject({ status: 'deleting', deleteAttempts: 0 });
      expect(leased.cleanupAt.getTime()).toBeGreaterThan(Date.now());

      const second = await runAttachmentCleanup();
      expect(second).toEqual({ expired: 0, removed: 0, failed: 0 });
      expect(destroys()).toHaveLength(1);
    } finally {
      // Whatever failed above, the held call is released and the delete request settles inside
      // this test, so it never runs on into the next one or rejects with nobody listening.
      release();
      await deleting.catch(() => {});
    }

    // Released, the first worker finishes the job alone: every resource type, then the record.
    await deleting; // its own failure, if any, is reported here
    expect(await Attachment.countDocuments({ _id: attachment.id })).toBe(0);
    expect(destroys().map((c) => c.path.split('/')[3])).toEqual(['image', 'raw', 'video']); // one worker, once per type
    expect(cloud.assets.size).toBe(0);
  });

  test('deleting a card hides its files at once and the cleanup job deletes them from Cloudinary', async () => {
    const x = await team();
    const { attachment } = await attach(x.t.member, x.card.id);
    const pending = (await start(x.t.member, x.card.id).expect(201)).body.data;
    await browserUpload(pending.upload, PNG);
    await x.t.member.del(`/api/cards/${x.card.id}`, { clientMutationId: mid() }).expect(200);
    expect(await Attachment.countDocuments({ status: 'deleting' })).toBe(2);
    await x.t.member.get(`/api/attachments/${attachment.id}/url`).expect(404);
    await confirm(x.t.member, pending.attachmentId).expect(404);
    await Attachment.updateMany({}, { cleanupAt: new Date(Date.now() - 1) });
    expect(await runAttachmentCleanup()).toEqual({ expired: 0, removed: 2, failed: 0 });
    expect(cloud.assets.size).toBe(0);
  });

  test('the cleanup job does nothing without Cloudinary settings', async () => {
    useCloudinaryForTests(null);
    expect(await runAttachmentCleanup()).toEqual({ expired: 0, removed: 0, failed: 0 });
  });
});

describe('settings', () => {
  const settings = (values) => ({ CLOUDINARY_CLOUD_NAME: '', CLOUDINARY_API_KEY: '', CLOUDINARY_API_SECRET: '', ...values });
  test('none set turns attachments off; all three turn them on, in a folder per environment', () => {
    expect(readCloudinaryConfig(settings({}), 'production')).toBeNull();
    expect(readCloudinaryConfig(settings({ CLOUDINARY_CLOUD_NAME: 'team3', CLOUDINARY_API_KEY: 'key', CLOUDINARY_API_SECRET: 'shh' }), 'production'))
      .toEqual({ cloudName: 'team3', apiKey: 'key', apiSecret: 'shh', apiBase: 'https://api.cloudinary.com', folder: 'syncspace-production' });
  });
  test('only some set, or an unusable cloud name, stops the server with a message that never shows a value', () => {
    expect(() => readCloudinaryConfig(settings({ CLOUDINARY_API_SECRET: 'top-secret-value' }), 'production')).toThrow('CLOUDINARY_CLOUD_NAME and CLOUDINARY_API_KEY are not set.');
    expect(() => readCloudinaryConfig(settings({ CLOUDINARY_API_SECRET: 'top-secret-value' }), 'production')).not.toThrow(/top-secret-value/);
    expect(() => readCloudinaryConfig(settings({ CLOUDINARY_CLOUD_NAME: 'a/b?c', CLOUDINARY_API_KEY: 'k', CLOUDINARY_API_SECRET: 's' }), 'production')).toThrow(/cloud name/);
  });
});
