import { ATTACHMENT_TYPES, MAX_ATTACHMENT_BYTES, MAX_FILE_NAME } from '../models/Attachment.js';
import { HttpError } from '../utils/httpError.js';
import { onlyFields, readMutationId } from './card.js';

// Bodies of the attachment routes (contract agreed with Priyanka). Unknown fields are refused.
// The declared type and size are only a first check: the stored file is checked with Cloudinary
// before it is listed (src/services/attachmentService.js, confirmUpload).
const fail = (message) => { throw new HttpError(400, message); };
const MB = MAX_ATTACHMENT_BYTES / 1024 / 1024;
const TYPES_TEXT = `Only images (PNG, JPEG, GIF, WebP), PDF, text, CSV and Word, Excel or PowerPoint files can be attached.`;

function readFileName(value) {
  if (typeof value !== 'string') fail('Give the file a name.');
  const name = value.normalize('NFC').trim();
  if (!name || name.length > MAX_FILE_NAME) fail(`Use a file name of up to ${MAX_FILE_NAME} characters.`);
  // A plain name: no folders, control characters or names made only of dots.
  if (/[\u0000-\u001f\u007f/\\]/.test(name) || /^\.+$/.test(name)) fail('Use a plain file name, without folders.');
  return name;
}

/** POST /api/cards/:id/attachments/uploads: `{ fileName, mimeType, size, clientMutationId }`. */
export function readNewUpload(body) {
  const input = body ?? {};
  onlyFields(input, ['fileName', 'mimeType', 'size', 'clientMutationId']);
  const fileName = readFileName(input.fileName);
  const mimeType = typeof input.mimeType === 'string' ? input.mimeType.trim().toLowerCase() : '';
  const type = Object.hasOwn(ATTACHMENT_TYPES, mimeType) ? ATTACHMENT_TYPES[mimeType] : null;
  if (!type) fail(TYPES_TEXT);
  const extension = /\.([a-z0-9]{1,8})$/i.exec(fileName)?.[1]?.toLowerCase();
  if (!type.extensions.includes(extension)) fail(`The file name must end in .${type.extensions.join(' or .')} for this type of file.`);
  if (!Number.isInteger(input.size) || input.size < 1) fail('The file is empty.');
  if (input.size > MAX_ATTACHMENT_BYTES) fail(`Files can be up to ${MB} MB.`);
  const clientMutationId = readMutationId(input.clientMutationId);
  const fields = { fileName, mimeType, size: input.size };
  return { clientMutationId, payload: fields, input: fields };
}

/** POST /api/attachments/:id/confirm and DELETE /api/attachments/:id: `{ clientMutationId }`. */
export function readAttachmentChange(body) {
  onlyFields(body ?? {}, ['clientMutationId']);
  return { clientMutationId: readMutationId(body?.clientMutationId), payload: {} };
}

/** GET /api/attachments/:id/url?download=true: open (the default) or download. */
export function readUrlQuery(query) {
  const input = query ?? {};
  if (Object.keys(input).some((key) => key !== 'download') || !['true', 'false', undefined].includes(input.download)) fail('Check the request and try again.');
  return { download: input.download === 'true' };
}
