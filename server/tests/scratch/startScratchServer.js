// Starts the normal API (src/server.js) for browser checks, against the disposable scratch
// database only. Run from server/:
//
//   SCRATCH_MONGODB_URI=mongodb://127.0.0.1:<port>/syncspace-presence-scratch node tests/scratch/startScratchServer.js
//
// The guard (scratchDatabase.js) runs first, before any database module is loaded; a refused or
// missing connection string stops here with exit code 1, and nothing falls back to MONGODB_URI
// from server/.env. Normal startup (npm run dev / npm start) does not use this file.
import { randomBytes } from 'node:crypto';
import { approveScratchDatabase, checkConnectedDatabase, SCRATCH_URI_VARIABLE } from './scratchDatabase.js';

const refuse = (message) => {
  console.error(`Scratch database guard: refused (${message})`);
  process.exit(1);
};

let approved;
try {
  approved = approveScratchDatabase(process.env[SCRATCH_URI_VARIABLE]);
} catch (error) {
  refuse(error.message);
}
console.log(`Scratch database: ${approved.name}`);
console.log('Scratch database guard: approved');

// dotenv (src/config/env.js) never overrides a variable that is already set, so server/.env
// cannot replace any of these. The secret is new for every run and never printed.
Object.assign(process.env, {
  MONGODB_URI: process.env[SCRATCH_URI_VARIABLE].trim(),
  NODE_ENV: 'development',
  // Blank, so server/.env cannot switch emails to Resend: they stay in the in-memory outbox
  // (GET /api/dev/emails) and a browser check never sends a real email.
  RESEND_API_KEY: '',
  EMAIL_FROM: '',
  PORT: process.env.PORT || '5055',
  CLIENT_URL: process.env.CLIENT_URL || 'http://localhost:5174',
  JWT_ACCESS_SECRET: randomBytes(48).toString('base64url'),
  ACCESS_TOKEN_EXPIRES_IN: '15m',
  REFRESH_TOKEN_EXPIRES_IN: '7d',
  // Never a real Cloudinary account from server/.env: attachments are off, or go to the
  // stand-in Cloudinary at SCRATCH_FAKE_CLOUDINARY_URL (tests/setup/fakeCloudinary.js) below.
  CLOUDINARY_CLOUD_NAME: '',
  CLOUDINARY_API_KEY: '',
  CLOUDINARY_API_SECRET: '',
});
if (process.env.SCRATCH_FAKE_CLOUDINARY_URL) {
  const { FAKE } = await import('../setup/fakeCloudinary.js');
  const { useCloudinaryForTests } = await import('../../src/config/cloudinary.js');
  useCloudinaryForTests({ ...FAKE, apiBase: process.env.SCRATCH_FAKE_CLOUDINARY_URL, folder: 'syncspace-scratch' });
  console.log(`File attachments: the stand-in Cloudinary at ${process.env.SCRATCH_FAKE_CLOUDINARY_URL}`);
}

// Connect first and check which database actually opened; server.js then reuses the connection.
const { connectDatabase, disconnectDatabase } = await import('../../src/config/database.js');
try {
  checkConnectedDatabase(await connectDatabase(process.env.MONGODB_URI));
} catch (error) {
  await disconnectDatabase().catch(() => {});
  refuse(error.message);
}
await import('../../src/server.js');
