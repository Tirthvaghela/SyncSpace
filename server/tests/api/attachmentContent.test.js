import { crc32 } from 'node:zlib';
import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { useCloudinaryForTests } from '../../src/config/cloudinary.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Attachment, Membership, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';
import { browserUpload, PDF, PNG, startFakeCloudinary } from '../setup/fakeCloudinary.js';

// What an uploaded file really contains (src/services/fileContent.js), checked when the upload is
// confirmed: PDF and Office files by their signature (the `file-type` library), text and CSV as
// text that is not a binary file or a web page. Real files of each kind are accepted; anything
// whose content is not what its name and type say is deleted and refused. Against the stand-in
// Cloudinary over real HTTP and the real database.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(60_000);

const MIME = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  csv: 'text/csv',
};
const NOT_VERIFIED = /couldn't be verified, so it was removed/;

// A ZIP with stored (uncompressed) entries: enough to be a real Office file to a reader.
function zip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const data = Buffer.from(text);
    const nameBytes = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    parts.push(local, nameBytes, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(nameBytes.length, 28); entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}
const types = (main) => `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/main" ContentType="${main}"/></Types>`;
const DOCX = zip([['[Content_Types].xml', types('application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml')], ['word/document.xml', '<w:document/>']]);
const XLSX = zip([['[Content_Types].xml', types('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml')], ['xl/workbook.xml', '<workbook/>']]);
const PPTX = zip([['[Content_Types].xml', types('application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml')], ['ppt/presentation.xml', '<p:presentation/>']]);
const PLAIN_ZIP = zip([['notes.txt', 'just a zip']]);
const UTF8_TEXT = Buffer.from('Meeting notes\nCafé décisions: ship on Friday ✓\n');
const CSV_1252 = Buffer.from([...Buffer.from('name,city\nRen'), 0xe9, ...Buffer.from(',Z'), 0xfc, ...Buffer.from('rich\n')]); // Excel's "CSV (Comma delimited)"
const TEXT_UTF16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Unicode text from Excel\r\n', 'utf16le')]);
const BINARY = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x13, 0x37]); // an ELF executable's start
const HTML = Buffer.from('  <!DOCTYPE html><html><body><script>alert(1)</script></body></html>');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const XML = Buffer.from('﻿<?xml version="1.0"?><root/>');
// Markup that does not start with <html or <svg, but that a browser sniffing the content would
// still take for a web page (WHATWG MIME sniffing: <!--, <div, <a, <p, <style, ...).
const SVG_AFTER_COMMENT = Buffer.from('<!-- chart --><svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
const SVG_DOCTYPE = Buffer.from('<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN"><svg xmlns="http://www.w3.org/2000/svg"/>');
const HTML_FRAGMENT = Buffer.from('\n<div><img src=x onerror="alert(1)"></div>');
// Text that only mentions markup, or uses < as a symbol, is still text.
const TEXT_WITH_MARKUP_LATER = Buffer.from('Notes on the page\nUse <div> for the header, and keep 1 < 2.\n');
const CSV_WITH_LT = Buffer.from('limit,value\n< 10,low\n');

let passwordHash;
let cloud;
let seq = 0;
const mid = () => { seq += 1; return `m_content_${seq}`; };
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

async function setup() {
  const owner = await User.create({ name: 'Olivia Test', firstName: 'Olivia', initials: 'OT', email: 'olivia@team3.dev', passwordHash, color: 'var(--user-1)', verified: true });
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  await Membership.create({ user: owner._id, workspace: workspace._id, role: 'owner' });
  await User.updateOne({ _id: owner._id }, { activeWorkspace: workspace._id });
  const token = (await request(app).post('/api/auth/login').send({ email: owner.email, password: PASSWORD }).expect(200)).body.data.accessToken;
  const call = (method, path, body) => request(app)[method](path).set('Authorization', `Bearer ${token}`).send(body);
  const board = (await call('post', '/api/boards', { name: 'Sprint', template: 'sprint' }).expect(201)).body.data;
  const { lists } = (await call('get', `/api/boards/${board.id}`).expect(200)).body.data;
  const { card } = (await call('post', `/api/boards/${board.id}/cards`, { listId: lists[0].id, title: 'Spec', position: 1, clientMutationId: mid() }).expect(201)).body.data;
  return { call, card };
}

// Authorise an upload of `data` as `fileName` with `mimeType`, upload it as a browser would, then
// confirm: the confirm response and the attachment id.
async function upload(x, data, fileName, mimeType) {
  const started = (await x.call('post', `/api/cards/${x.card.id}/attachments/uploads`, { fileName, mimeType, size: data.length, clientMutationId: mid() }).expect(201)).body.data;
  expect((await browserUpload(started.upload, data)).status).toBe(200);
  const confirmed = await x.call('post', `/api/attachments/${started.attachmentId}/confirm`, { clientMutationId: mid() });
  return { confirmed, id: started.attachmentId };
}

describe('genuine files are accepted', () => {
  test.each([
    ['report.pdf', MIME.pdf, PDF],
    ['plan.docx', MIME.docx, DOCX],
    ['budget.xlsx', MIME.xlsx, XLSX],
    ['deck.pptx', MIME.pptx, PPTX],
    ['notes.txt', MIME.txt, UTF8_TEXT],
    ['people.csv', MIME.csv, CSV_1252],
    ['export.txt', MIME.txt, TEXT_UTF16],
    ['markup-notes.txt', MIME.txt, TEXT_WITH_MARKUP_LATER],
    ['thresholds.csv', MIME.csv, CSV_WITH_LT],
  ])('%s', async (fileName, mimeType, data) => {
    const x = await setup();
    const { confirmed } = await upload(x, data, fileName, mimeType);
    expect(confirmed.status).toBe(201);
    expect(confirmed.body.data.attachment).toMatchObject({ fileName, mimeType, size: data.length });
  });
});

describe('content that is not what it claims is deleted and refused', () => {
  test.each([
    ['an image named as a PDF', 'scan.pdf', MIME.pdf, PNG],
    ['a PDF named as a Word file', 'plan.docx', MIME.docx, PDF],
    ['a Word file named as a spreadsheet', 'budget.xlsx', MIME.xlsx, DOCX],
    ['a plain ZIP named as a Word file', 'plan.docx', MIME.docx, PLAIN_ZIP],
    ['text named as a PDF', 'report.pdf', MIME.pdf, UTF8_TEXT],
    ['an executable named as text', 'notes.txt', MIME.txt, BINARY],
    ['an executable named as CSV', 'data.csv', MIME.csv, BINARY],
    ['a PDF named as text', 'notes.txt', MIME.txt, PDF],
    ['a Word file named as CSV', 'data.csv', MIME.csv, DOCX],
    ['an HTML page named as text', 'page.txt', MIME.txt, HTML],
    ['an SVG image named as CSV', 'chart.csv', MIME.csv, SVG],
    ['an XML document named as text', 'feed.txt', MIME.txt, XML],
    ['an SVG image after a comment, named as text', 'chart.txt', MIME.txt, SVG_AFTER_COMMENT],
    ['an SVG image with its doctype, named as CSV', 'chart.csv', MIME.csv, SVG_DOCTYPE],
    ['an HTML fragment named as text', 'page.txt', MIME.txt, HTML_FRAGMENT],
  ])('%s', async (what, fileName, mimeType, data) => {
    const x = await setup();
    const { confirmed, id } = await upload(x, data, fileName, mimeType);
    expect(confirmed.status).toBe(422);
    expect(confirmed.body.message).toMatch(NOT_VERIFIED);
    expect(cloud.assets.size).toBe(0); // the stored file itself was deleted from Cloudinary
    const stored = await Attachment.findById(id);
    expect(stored === null || stored.status !== 'ready').toBe(true);
    const listed = (await x.call('get', `/api/cards/${x.card.id}/attachments`).expect(200)).body.data;
    expect(JSON.stringify(listed)).not.toContain(id);
  });
});

describe('when the file cannot be read', () => {
  test('a failed download is a storage error, not a refusal: the upload stays pending and a retry lists it', async () => {
    const x = await setup();
    const started = (await x.call('post', `/api/cards/${x.card.id}/attachments/uploads`, { fileName: 'report.pdf', mimeType: MIME.pdf, size: PDF.length, clientMutationId: mid() }).expect(201)).body.data;
    expect((await browserUpload(started.upload, PDF)).status).toBe(200);
    const realFetch = globalThis.fetch;
    const spy = jest.spyOn(globalThis, 'fetch').mockImplementation((url, init) => (String(url).includes('/raw/download')
      ? Promise.reject(new TypeError('fetch failed'))
      : realFetch(url, init)));
    const failed = await x.call('post', `/api/attachments/${started.attachmentId}/confirm`, { clientMutationId: mid() });
    expect(failed.status).toBe(502);
    expect((await Attachment.findById(started.attachmentId)).status).toBe('pending');
    spy.mockRestore();
    await x.call('post', `/api/attachments/${started.attachmentId}/confirm`, { clientMutationId: mid() }).expect(201);
  });
});

describe('unsupported types stay blocked before any upload', () => {
  test.each([
    ['x.svg', 'image/svg+xml'],
    ['x.html', 'text/html'],
    ['x.exe', 'application/x-msdownload'],
  ])('%s', async (fileName, mimeType) => {
    const x = await setup();
    const refused = await x.call('post', `/api/cards/${x.card.id}/attachments/uploads`, { fileName, mimeType, size: 10, clientMutationId: mid() });
    expect(refused.status).toBe(400);
    expect(refused.body.message).toMatch(/Only images/);
  });
});
