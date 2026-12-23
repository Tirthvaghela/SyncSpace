import { createSeed } from './seed.js';

// Stands in for MongoDB. localStorage lets every open tab share one database.
const KEY = 'syncspace.mock.db.v1';

export function readDb() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY));
    if (saved) return saved;
  } catch { /* unreadable data is replaced by the seed */ }
  return writeDb(createSeed());
}

export function writeDb(db) {
  localStorage.setItem(KEY, JSON.stringify(db));
  return db;
}

export function resetDb() {
  localStorage.removeItem(KEY);
  location.reload();
}

// Real clock time on the pinned demo date.
export const now = () => `2026-12-01T${new Date().toTimeString().slice(0, 8)}`;
