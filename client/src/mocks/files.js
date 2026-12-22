import { readDb, writeDb } from './db.js';

// Mock file storage, standing in for Cloudinary in mock mode (services/api/attachments.js,
// sendToStorage). An "upload" reports progress, then records the file's real size for the mock's
// confirm (handlers/attachments.js). Files up to 1 MB are kept in this browser so they can be
// opened; larger ones are only described.
export const MOCK_KEPT_BYTES = 1024 * 1024;
const key = (id) => `syncspace.mock.file.${id}`;
const FAIL_NEXT = 'syncspace.mock.failUpload'; // tests: the next upload fails
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const asDataUrl = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
});

export async function storeFile(upload, file, { onProgress, signal } = {}) {
  const id = upload.fields.attachment_id;
  for (const done of [0.2, 0.45, 0.7, 1]) {
    await pause(150);
    if (signal?.aborted) throw Object.assign(new Error('canceled'), { name: 'CanceledError' });
    if (done > 0.5 && localStorage.getItem(FAIL_NEXT)) {
      localStorage.removeItem(FAIL_NEXT);
      throw Object.assign(new Error("Couldn't upload the file. Check your connection and try again."), { status: 0 });
    }
    onProgress?.(done);
  }
  const kept = file.size <= MOCK_KEPT_BYTES;
  if (kept) localStorage.setItem(key(id), await asDataUrl(file));
  const db = readDb();
  db.uploads = { ...db.uploads, [id]: { size: file.size, kept } };
  writeDb(db);
}

export const fileData = (id) => localStorage.getItem(key(id));
export const forgetFile = (id) => localStorage.removeItem(key(id));
