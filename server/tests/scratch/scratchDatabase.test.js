import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createTestDatabaseServer } from '../setup/database.js';
import {
  approveScratchDatabase, checkConnectedDatabase, SCRATCH_DATABASE, SCRATCH_URI_VARIABLE, ScratchGuardError,
} from './scratchDatabase.js';

const SECRET = 'not-a-real-password-7f3a';
const LAUNCHER = fileURLToPath(new URL('./startScratchServer.js', import.meta.url));
const SERVER_DIR = fileURLToPath(new URL('../../', import.meta.url));

const refusal = (value) => {
  try {
    approveScratchDatabase(value);
  } catch (error) {
    expect(error).toBeInstanceOf(ScratchGuardError);
    return error.message;
  }
  throw new Error('accepted');
};

describe('scratch database guard', () => {
  test('the approved name is clearly disposable', () => {
    expect(SCRATCH_DATABASE).toBe('syncspace-presence-scratch');
    expect(SCRATCH_URI_VARIABLE).toBe('SCRATCH_MONGODB_URI');
  });

  test.each([undefined, null, '', '   ', 42])('refuses a missing connection string: %p', (value) => {
    expect(refusal(value)).toBe('SCRATCH_MONGODB_URI is not set');
  });

  test.each([
    ['not a uri', 'not a valid MongoDB connection string'],
    ['mongodb://', 'and name a host'],
    ['mongodb:///syncspace-presence-scratch', 'and name a host'],
    [`mongodb://user:${SECRET}@127.0.0.1:notaport/${SCRATCH_DATABASE}`, 'not a valid MongoDB connection string'],
    [`http://127.0.0.1:27017/${SCRATCH_DATABASE}`, 'must start with mongodb:// or mongodb+srv://'],
    [`postgres://user:${SECRET}@db.example.com/${SCRATCH_DATABASE}`, 'must start with mongodb:// or mongodb+srv://'],
    ['mongodb://127.0.0.1:27017/%E0%A4%A', 'cannot be read'],
  ])('refuses a malformed connection string: %s', (value, message) => {
    const text = refusal(value);
    expect(text).toContain(message);
    expect(text).not.toContain(SECRET);
  });

  test.each([
    'mongodb://127.0.0.1:27017',
    'mongodb://127.0.0.1:27017/',
    'mongodb://127.0.0.1:27017/?authSource=admin',
  ])('refuses a connection string that names no database: %s', (value) => {
    expect(refusal(value)).toContain('names no database');
  });

  test.each([
    [`mongodb://127.0.0.1:27017/syncspace-dev`, 'is a development database'],
    [`mongodb+srv://user:${SECRET}@cluster0.example.net/syncspace-dev?retryWrites=true&w=majority`, 'is a development database'],
    [`mongodb+srv://user:${SECRET}@cluster0.example.net/syncspace-prod`, 'is a production database'],
    [`mongodb+srv://user:${SECRET}@cluster0.example.net/syncspace-production`, 'is a production database'],
    [`mongodb+srv://user:${SECRET}@cluster0.example.net/syncspace_live`, 'is a production database'],
    [`mongodb+srv://user:${SECRET}@cluster0.example.net/syncspace-staging`, 'is a staging database'],
    [`mongodb+srv://user:${SECRET}@cluster0.example.net/syncspace-presence-scratch-prod`, 'is a production database'],
  ])('refuses development, production and staging databases: %s', (value, message) => {
    const text = refusal(value);
    expect(text).toContain(message);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('cluster0');
  });

  test.each(['syncspace', 'test', 'admin', 'syncspace-test', 'syncspace-scratch', 'SYNCSPACE-PRESENCE-SCRATCH',
    'syncspace-presence-scratch2', ' syncspace-presence-scratch', 'syncspace-presence-scratch/extra'])(
    'refuses any other name: %p', (name) => {
      expect(refusal(`mongodb://127.0.0.1:27017/${encodeURIComponent(name).replace('%2F', '/')}`)).toContain('only "syncspace-presence-scratch" is allowed');
    },
  );

  test.each([
    `mongodb://127.0.0.1:27017/${SCRATCH_DATABASE}`,
    `mongodb://127.0.0.1:27017/${SCRATCH_DATABASE}?replicaSet=rs0`,
    `  mongodb://localhost:4000/${SCRATCH_DATABASE}  `,
    `mongodb+srv://user:${SECRET}@cluster0.example.net/${SCRATCH_DATABASE}?retryWrites=true`,
  ])('accepts only the approved scratch database: %s', (value) => {
    expect(approveScratchDatabase(value)).toEqual({ name: SCRATCH_DATABASE });
  });

  test('checks the database a connection actually opened', () => {
    expect(checkConnectedDatabase({ name: SCRATCH_DATABASE })).toBe(SCRATCH_DATABASE);
    for (const connection of [{ name: 'syncspace-dev' }, { name: 'test' }, {}, undefined]) {
      expect(() => checkConnectedDatabase(connection)).toThrow(ScratchGuardError);
    }
  });
});

// Runs the launcher as a real process. Resolves when it exits, or when `until` appears.
function launch(env, until) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [LAUNCHER], { cwd: SERVER_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const done = (code) => { child.kill(); resolve({ code, output }); };
    const read = (chunk) => { output += chunk; if (until && output.includes(until)) done('running'); };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('exit', (code) => done(code));
  });
}

const freePort = () => new Promise((resolve) => {
  const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

describe('scratch server launcher', () => {
  // A real-looking development database that must never be used, even though it is set.
  const devUri = `mongodb://user:${SECRET}@127.0.0.1:1/syncspace-dev`;
  const base = () => {
    const env = { ...process.env, MONGODB_URI: devUri, PORT: '1', CLIENT_URL: 'http://localhost:5174' };
    delete env[SCRATCH_URI_VARIABLE];
    return env;
  };

  test.each([
    ['missing', undefined, 'SCRATCH_MONGODB_URI is not set'],
    ['malformed', 'not a uri', 'not a valid MongoDB connection string'],
    ['syncspace-dev', devUri, 'is a development database'],
    ['production', `mongodb+srv://user:${SECRET}@cluster0.example.net/syncspace-prod`, 'is a production database'],
  ])('refuses a %s database before connecting, without falling back to MONGODB_URI', async (_, uri, message) => {
    const { code, output } = await launch({ ...base(), ...(uri !== undefined && { [SCRATCH_URI_VARIABLE]: uri }) });
    expect(code).toBe(1);
    expect(output).toContain('Scratch database guard: refused');
    expect(output).toContain(message);
    expect(output).not.toContain('approved');
    expect(output).not.toContain('Server running');
    expect(output).not.toContain(SECRET);
  }, 30_000);

  test('starts the normal API on the approved scratch database only', async () => {
    const mongo = await createTestDatabaseServer();
    try {
      const port = await freePort();
      const scratchUri = mongo.getUri(SCRATCH_DATABASE);
      // Resend settings from the environment (as server/.env might hold) must not make it send real email.
      const emailKey = 're_scratch_test_key_not_real';
      const { code, output } = await launch({
        ...base(), [SCRATCH_URI_VARIABLE]: scratchUri, PORT: String(port), RESEND_API_KEY: emailKey, EMAIL_FROM: 'SyncSpace <no-reply@syncspace.example>',
      }, 'Server running');
      expect(code).toBe('running');
      expect(output).toContain(`Scratch database: ${SCRATCH_DATABASE}\nScratch database guard: approved`);
      expect(output).toContain(`Server running on port ${port} (development)`);
      expect(output).toContain('Emails: kept in memory at GET /api/dev/emails, not sent');
      expect(output).not.toContain('sent through Resend');
      expect(output).not.toContain(emailKey);
      expect(output).not.toContain(scratchUri);
      expect(output).not.toContain(SECRET);
    } finally {
      await mongo.stop();
    }
  }, 120_000);
});
