import { fileTypeFromBuffer, fileTypeFromStream } from 'file-type';
import { CloudinaryError, downloadUrl, TIMEOUT_MS } from './cloudinary.js';

// What an uploaded file really contains, checked before it is listed (attachmentService.js,
// confirmUpload). Cloudinary already reads images itself (their format is checked there); this
// covers the files it stores as "raw":
// - PDF and Office (docx, xlsx, pptx): the content's signature, read by the maintained `file-type`
//   library (Office files are recognised from inside their ZIP container), must be the declared
//   type. Only a signature is checked: a file with the right signature but a damaged body passes.
// - Text and CSV have no signature. They must not be a binary file (no zero byte in the first 8 KB,
//   unless they start with a UTF-16 byte-order mark, as Excel's "Unicode text" does; any 8-bit
//   encoding is fine, so Excel's Windows-1252 CSV files are accepted), `file-type` must find no
//   binary format in them, and they must not begin with a tag, comment, doctype or XML declaration (SVG and HTML
//   stay blocked, also under a text name).
//
// Resolves true or false. A download that fails (network, timeout, an error answer) throws a
// CloudinaryError, so the upload stays pending and can be confirmed again, rather than refused.

const LINK_SECONDS = 60;
const TEXT_SAMPLE = 64 * 1024;
const BINARY_WINDOW = 8000;
// Any tag, comment, doctype or XML declaration at the start: a superset of what browsers sniff as a
// web page (WHATWG MIME sniffing: <!--, <!DOCTYPE, <?xml, <html, <div, <a, <p, <svg, <script, ...).
// "< 10" or markup that only appears later in the text is still text.
const MARKUP = /^<[a-z!?]/i;
export const SIGNED_TYPES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);
export const TEXT_TYPES = new Set(['text/plain', 'text/csv']);

/** Is this text, not a binary file or a web page in disguise? `bytes`: the start of the file. */
export async function looksLikeText(bytes) {
  const utf16 = bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff));
  if (!utf16 && bytes.subarray(0, BINARY_WINDOW).includes(0)) return false;
  if (!utf16 && await fileTypeFromBuffer(bytes)) return false; // a recognised binary format
  const encoding = utf16 ? (bytes[0] === 0xff ? 'utf-16le' : 'utf-16be') : 'utf-8';
  const start = new TextDecoder(encoding).decode(bytes.subarray(0, 1024)).replace(/^﻿/, '').trimStart();
  return !MARKUP.test(start);
}

/** Does `stream` (a web ReadableStream of the file) hold a `mimeType` file? */
export async function contentMatches(mimeType, stream) {
  if (SIGNED_TYPES.has(mimeType)) {
    try {
      return (await fileTypeFromStream(stream))?.mime === mimeType;
    } catch {
      return false; // unreadable: not what it claims to be
    }
  }
  if (TEXT_TYPES.has(mimeType)) {
    const reader = stream.getReader();
    const chunks = [];
    let length = 0;
    try {
      while (length < TEXT_SAMPLE) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        length += value.length;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const bytes = Buffer.concat(chunks).subarray(0, TEXT_SAMPLE);
    return bytes.length > 0 && looksLikeText(bytes);
  }
  return false; // no other raw type is allowed
}

/** Downloads the stored raw file through a short signed link and checks it (see above). */
export async function verifyStoredContent(config, attachment) {
  const url = downloadUrl(config, {
    resourceType: attachment.resourceType, publicId: attachment.publicId, expiresAt: new Date(Date.now() + LINK_SECONDS * 1000),
  });
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(config.timeoutMs ?? TIMEOUT_MS) });
  } catch (error) {
    throw new CloudinaryError(`Reading the upload failed: ${error.name}`, { retryable: true });
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new CloudinaryError(`Reading the upload failed with ${response.status}`, { status: response.status, retryable: response.status === 429 || response.status >= 500 });
  }
  try {
    return await contentMatches(attachment.mimeType, response.body);
  } finally {
    await response.body.cancel().catch(() => {});
  }
}
