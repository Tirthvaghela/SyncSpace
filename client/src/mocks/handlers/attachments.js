import { uuid } from '../../lib/ids.js';
import { fileData, forgetFile } from '../files.js';
import { addLog, fail, findCard, publish, roleOf } from './shared.js';

// File attachments as the server answers them (README, "Attachments"; server:
// src/services/attachmentService.js): the same routes, bodies, checks and messages. Mock storage
// stands in for Cloudinary (../files.js), so nothing leaves the browser.
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_PER_CARD = 20;
const EDITORS = ['owner', 'admin', 'member'];
const FILE_GONE = 'This file no longer exists.';
const TYPES = {
  'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg'], 'image/gif': ['gif'], 'image/webp': ['webp'],
  'application/pdf': ['pdf'], 'text/plain': ['txt'], 'text/csv': ['csv'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['pptx'],
};

const all = (ctx) => { ctx.db.attachments ??= []; return ctx.db.attachments; };
const view = (ctx, a) => {
  const { status, uploadedBy, ...rest } = a;
  return { ...rest, uploadedBy, canDelete: EDITORS.includes(roleOf(ctx)) };
};

function readUpload(body) {
  const name = typeof body?.fileName === 'string' ? body.fileName.normalize('NFC').trim() : '';
  if (!name) fail(400, 'Give the file a name.');
  if (name.length > 255) fail(400, 'Use a file name of up to 255 characters.');
  if (/[\u0000-\u001f\u007f/\\]/.test(name) || /^\.+$/.test(name)) fail(400, 'Use a plain file name, without folders.');
  const mimeType = String(body.mimeType ?? '').trim().toLowerCase();
  if (!Object.hasOwn(TYPES, mimeType)) fail(400, 'Only images (PNG, JPEG, GIF, WebP), PDF, text, CSV and Word, Excel or PowerPoint files can be attached.');
  const extension = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toLowerCase();
  if (!TYPES[mimeType].includes(extension)) fail(400, `The file name must end in .${TYPES[mimeType].join(' or .')} for this type of file.`);
  if (!Number.isInteger(body.size) || body.size < 1) fail(400, 'The file is empty.');
  if (body.size > MAX_BYTES) fail(400, 'Files can be up to 10 MB.');
  return { fileName: name, mimeType, size: body.size };
}

// The attachment and its card, if this person may open (or with `action`, change) the board.
function findAttachment(ctx, id, statuses, action) {
  const attachment = all(ctx).find((a) => a.id === id && statuses.includes(a.status)) ?? fail(404, FILE_GONE);
  try {
    return { attachment, ...findCard(ctx, attachment.cardId, action) };
  } catch (error) {
    if (error.status === 404) fail(404, FILE_GONE);
    throw error;
  }
}

export default [
  ['GET', '/cards/:id/attachments', (ctx) => {
    const { card } = findCard(ctx, ctx.params[0]);
    return { attachments: all(ctx).filter((a) => a.cardId === card.id && a.status === 'ready').map((a) => view(ctx, a)) };
  }],
  ['POST', '/cards/:id/attachments/uploads', (ctx) => {
    const { card, board } = findCard(ctx, ctx.params[0], 'card:edit');
    const input = readUpload(ctx.body);
    if (all(ctx).filter((a) => a.cardId === card.id && a.status === 'ready').length >= MAX_PER_CARD) fail(409, 'A card can have up to 20 files. Remove one first.');
    const id = uuid();
    all(ctx).push({
      id, cardId: card.id, boardId: board.id, ...input, kind: input.mimeType.startsWith('image/') ? 'image' : 'file',
      width: null, height: null, uploadedBy: ctx.user.id, createdAt: ctx.now, status: 'pending',
    });
    return { attachmentId: id, upload: { url: 'mock-storage://upload', fields: { attachment_id: id } }, expiresAt: new Date(Date.now() + 70 * 60_000).toISOString() };
  }],
  ['POST', '/attachments/:id/confirm', (ctx) => {
    const { attachment, card, board } = findAttachment(ctx, ctx.params[0], ['pending', 'ready'], 'card:edit');
    if (attachment.uploadedBy !== ctx.user.id) fail(404, FILE_GONE);
    if (attachment.status === 'ready') return { attachment: view(ctx, attachment), version: board.version };
    ctx.rejectIfAsked();
    const stored = ctx.db.uploads?.[attachment.id] ?? fail(409, "The file hasn't reached storage yet. Try again in a moment.");
    if (stored.size > MAX_BYTES) {
      ctx.db.attachments = all(ctx).filter((a) => a !== attachment);
      fail(422, 'Only images, PDFs, text, CSV and Office files up to 10 MB can be attached.');
    }
    Object.assign(attachment, { status: 'ready', size: stored.size });
    addLog(ctx, card, `attached ${attachment.fileName}`);
    publish(ctx, board, 'attachment:created', { attachment: view(ctx, attachment) });
    return { attachment: view(ctx, attachment), version: board.version };
  }],
  ['GET', '/attachments/:id/url', (ctx) => {
    const { attachment } = findAttachment(ctx, ctx.params[0], ['ready']);
    const url = fileData(attachment.id) ?? fail(404, 'Mock mode keeps only files up to 1 MB, so this one cannot be opened.');
    return { url, expiresAt: new Date(Date.now() + 300_000).toISOString() };
  }],
  ['DELETE', '/attachments/:id', (ctx) => {
    const { attachment, card, board } = findAttachment(ctx, ctx.params[0], ['ready'], 'card:edit');
    ctx.db.attachments = all(ctx).filter((a) => a !== attachment);
    forgetFile(attachment.id);
    addLog(ctx, card, `removed the file ${attachment.fileName}`);
    publish(ctx, board, 'attachment:deleted', { attachmentId: attachment.id, cardId: card.id });
    return { attachment: { id: attachment.id, cardId: card.id }, version: board.version };
  }],
];
