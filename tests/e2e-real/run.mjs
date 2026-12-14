// Browser tests against the REAL backend (not the mocks): an in-memory MongoDB, the normal API
// through the scratch launcher (server/tests/scratch/startScratchServer.js, which accepts only
// the throwaway database "syncspace-presence-scratch"), the real client on Vite, and Cypress.
// Everything is removed at the end; no real database or email is involved.
//
//   node tests/e2e-real/run.mjs          (after `npm ci` in server/ and client/)
//
// Ports 5055 (API), 5056 (stand-in Cloudinary) and 5174 (app) must be free. Uploads go to the
// stand-in Cloudinary, which checks signatures as Cloudinary documents; no real account is used.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SERVER = `${ROOT}server`;
const CLIENT = `${ROOT}client`;
const require = createRequire(`${SERVER}/package.json`);
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient } = require('mongodb');
const argon2 = require('argon2');

const API = 'http://localhost:5055';
const CLOUDINARY_PORT = 5056; // the stand-in Cloudinary (server/tests/setup/fakeCloudinary.js)
const APP = 'http://localhost:5174';
const PASSWORD = 'real-backend-e2e-password';
const PEOPLE = [['owner', 'Olivia Owner'], ['member', 'Mo Member'], ['viewer', 'Vic Viewer']];

const children = [];
function start(command, args, { cwd, env, ready }) {
  const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], shell: command === 'npx' && process.platform === 'win32' });
  children.push(child);
  let output = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${args.join(' ')} did not start:\n${output}`)), 90_000);
    const read = (chunk) => { output += chunk; if (ready.test(output)) { clearTimeout(timer); resolve(child); } };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`${args.join(' ')} exited (${code}):\n${output}`)); });
  });
}

async function seed(uri) {
  const client = await MongoClient.connect(uri);
  const db = client.db();
  const now = new Date();
  const passwordHash = await argon2.hash(PASSWORD, { type: argon2.argon2id });
  const users = PEOPLE.map(([key, name], i) => ({
    name, firstName: name.split(' ')[0], initials: name.split(' ').map((w) => w[0]).join(''), email: `${key}@e2e.test`,
    passwordHash, verified: true, color: `var(--user-${i + 1})`, activeWorkspace: null, createdAt: now, updatedAt: now,
  }));
  const ids = Object.values((await db.collection('users').insertMany(users)).insertedIds);
  const { insertedId: workspace } = await db.collection('workspaces').insertOne({ name: 'E2E Team', slug: 'e2e-team', badge: 'E2', owner: ids[0], createdAt: now, updatedAt: now });
  await db.collection('memberships').insertMany(ids.map((user, i) => ({ user, workspace, role: ['owner', 'member', 'viewer'][i], createdAt: now, updatedAt: now })));
  await db.collection('users').updateMany({}, { $set: { activeWorkspace: workspace } });
  await client.close();
  return Object.fromEntries(PEOPLE.map(([key], i) => [key, String(ids[i])]));
}

let mongo;
let cloudinary;
try {
  const { startFakeCloudinary } = await import(new URL('../../server/tests/setup/fakeCloudinary.js', import.meta.url));
  cloudinary = await startFakeCloudinary({ port: CLOUDINARY_PORT, timeoutMs: 5000 });
  mongo = await MongoMemoryServer.create();
  const uri = mongo.getUri('syncspace-presence-scratch');
  await seed(uri);
  // REDIS_URL is blank so a Redis named in server/.env is never used (dotenv keeps a variable that
  // is already set): the run stays on its own, with every count in the scratch API's memory.
  await start(process.execPath, ['tests/scratch/startScratchServer.js'], {
    cwd: SERVER, env: { SCRATCH_MONGODB_URI: uri, PORT: '5055', CLIENT_URL: APP, TRUST_PROXY: '0', SCRATCH_FAKE_CLOUDINARY_URL: cloudinary.url, REDIS_URL: '' }, ready: /Server running on port \d+/,
  });
  await start('npx', ['vite', '--config', '../tests/e2e-real/vite.real.config.mjs'], {
    cwd: CLIENT, env: { VITE_USE_MOCKS: 'false', VITE_API_URL: `${API}/api`, VITE_SOCKET_URL: API }, ready: /ready in/, // Vite colours its output; these words stay together
  });
  const cypress = spawn('npx', [
    'cypress', 'run', '--config', `baseUrl=${APP},specPattern=../tests/e2e-real/**/*.cy.js,supportFile=false,video=false${process.env.E2E_EXTRA_CONFIG ? `,${process.env.E2E_EXTRA_CONFIG}` : ''}`,
  ], { cwd: CLIENT, stdio: 'inherit', shell: process.platform === 'win32' });
  process.exitCode = await new Promise((resolve) => { cypress.once('exit', resolve); });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  for (const child of children) {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill();
  }
  await new Promise((resolve) => { setTimeout(resolve, 1500); });
  await mongo?.stop();
  await cloudinary?.close();
}
