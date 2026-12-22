import axios from 'axios';
import { ApiError, request } from './http.js';

// File attachments (README, "Attachments"). A file goes straight from the browser to Cloudinary
// with fields the server signed for it, then the server is asked to confirm it; the session
// token is never sent to Cloudinary.
export const ATTACHMENT_TYPES = {
  'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg'], 'image/gif': ['gif'], 'image/webp': ['webp'],
  'application/pdf': ['pdf'], 'text/plain': ['txt'], 'text/csv': ['csv'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['pptx'],
};
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const ACCEPT = Object.values(ATTACHMENT_TYPES).flat().map((ext) => `.${ext}`).join(',');

export const attachmentsApi = {
  list: (cardId) => request('get', `/cards/${cardId}/attachments`),
  start: (cardId, body) => request('post', `/cards/${cardId}/attachments/uploads`, body),
  confirm: (id, clientMutationId) => request('post', `/attachments/${id}/confirm`, { clientMutationId }),
  link: (id, { download = false } = {}) => request('get', `/attachments/${id}/url${download ? '?download=true' : ''}`),
  remove: (id, clientMutationId) => request('delete', `/attachments/${id}`, { clientMutationId }),
};

/**
 * Posts `file` to storage with the signed `upload` from attachmentsApi.start. `onProgress`
 * receives 0..1. Rejects with an ApiError (status 0 when storage could not be reached), or with
 * axios's CanceledError when `signal` aborts it.
 */
export async function sendToStorage(upload, file, { onProgress, signal } = {}) {
  if (__USE_MOCKS__) {
    await (await import('../../mocks/files.js')).storeFile(upload, file, { onProgress, signal });
    return;
  }
  const form = new FormData();
  Object.entries(upload.fields).forEach(([key, value]) => form.append(key, String(value)));
  // Sent under the server's name: Cloudinary renames a raw file whose extension differs (SCAN.PDF).
  form.append('file', file, upload.fileName);
  try {
    // A plain axios call: not the API client, so no Authorization header or cookies.
    await axios.post(upload.url, form, { signal, onUploadProgress: (e) => onProgress?.(e.total ? e.loaded / e.total : 0) });
  } catch (error) {
    if (axios.isCancel(error)) throw error;
    throw new ApiError(error.response?.status ?? 0, error.response
      ? 'File storage refused this file. Try again, or choose another file.'
      : "Couldn't upload the file. Check your connection and try again.");
  }
}

// Mock mode's files are data URLs, which browsers will not open in a tab: they go as blob URLs.
const usable = async (url) => (url.startsWith('data:') ? URL.createObjectURL(await (await fetch(url)).blob()) : url);

/**
 * Opens a file in a new tab, or with `download` saves it as `fileName`. `getUrl` resolves with
 * a link from attachmentsApi.link. The tab is opened at once, while the click still counts as
 * the person's, so popup blockers allow it; it is closed again if the link cannot be had.
 */
export async function openAttachment(getUrl, { download = false, fileName } = {}) {
  if (download) {
    const anchor = document.createElement('a');
    anchor.href = await usable(await getUrl());
    anchor.download = fileName ?? '';
    anchor.rel = 'noopener';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    return;
  }
  const tab = window.open('', '_blank');
  if (tab) tab.opener = null;
  try {
    const url = await usable(await getUrl());
    if (tab) tab.location.href = url;
    else window.open(url, '_blank', 'noopener');
  } catch (error) {
    tab?.close();
    throw error;
  }
}

/** The problem with `file` the server would refuse it for, or null. */
export function checkFile(file) {
  const extension = /\.([a-z0-9]{1,8})$/i.exec(file.name)?.[1]?.toLowerCase();
  const type = ATTACHMENT_TYPES[file.type] ? file.type : Object.keys(ATTACHMENT_TYPES).find((t) => ATTACHMENT_TYPES[t].includes(extension));
  if (!type || !ATTACHMENT_TYPES[type].includes(extension)) return 'Only images (PNG, JPEG, GIF, WebP), PDF, text, CSV and Word, Excel or PowerPoint files can be attached.';
  if (file.size < 1) return 'The file is empty.';
  if (file.size > MAX_ATTACHMENT_BYTES) return 'Files can be up to 10 MB.';
  return null;
}

/** The MIME type to declare for `file`: the browser's, or the one its extension implies. */
export function typeOf(file) {
  if (ATTACHMENT_TYPES[file.type]) return file.type;
  const extension = /\.([a-z0-9]{1,8})$/i.exec(file.name)?.[1]?.toLowerCase();
  return Object.keys(ATTACHMENT_TYPES).find((t) => ATTACHMENT_TYPES[t].includes(extension)) ?? file.type;
}
