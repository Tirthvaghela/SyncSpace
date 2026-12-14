import { jest } from '@jest/globals';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { parse } from 'dotenv';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import { User } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { createTestDatabaseServer } from '../setup/database.js';

// Starts the real server (src/server.js) in its own process, exactly as `npm start` does, with
// the environment given here, against a throwaway in-memory MongoDB. Every variable from
// .env.example (and TRUST_PROXY) is set explicitly, blank when not wanted: dotenv never overrides
// a variable that is set, so nothing comes from server/.env and no real database is reached.
jest.setTimeout(90_000);

const SERVER = fileURLToPath(new URL('../../src/server.js', import.meta.url));
const CWD = fileURLToPath(new URL('../..', import.meta.url));
const KEYS = [...Object.keys(parse(readFileSync(new URL('../../.env.example', import.meta.url)))), 'TRUST_PROXY'];
const SECRET = 'startup-test-secret-that-is-long-enough-0123456789';
const PASSWORD = 'correct-horse-battery-9';

let mongo;
let uri;
const children = new Set();
beforeAll(async () => {
  mongo = await createTestDatabaseServer();
  uri = mongo.getUri('syncspace-startup-test');
  await connectDatabase(uri);
}, 180_000);
afterEach(async () => {
  await Promise.all([...children].map(stop));
});
afterAll(async () => {
  await disconnectDatabase();
  await mongo?.stop();
});

function freePort() {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function stop(child) {
  children.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => { child.once('exit', resolve); child.kill(); });
}

/**
 * Starts src/server.js with `vars` (on top of blanks for every known variable). Resolves with
 * { ready: true, port, output, child } once it logs that it is listening, or
 * { ready: false, code, output } if it exits first.
 */
async function start(vars) {
  const port = await freePort();
  const blanks = Object.fromEntries(KEYS.map((key) => [key, '']));
  const env = { ...process.env, ...blanks, PORT: String(port), ...vars };
  const child = spawn(process.execPath, [SERVER], { cwd: CWD, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server neither started nor stopped:\n${output}`)), 60_000);
    const check = () => {
      if (/Server running on port \d+/.test(output)) {
        clearTimeout(timer);
        resolve({ ready: true, port, child, get output() { return output; } });
      }
    };
    child.stdout.on('data', check);
    child.once('exit', (code) => {
      clearTimeout(timer);
      children.delete(child);
      resolve({ ready: false, code, output });
    });
  });
}

const development = () => ({ NODE_ENV: 'development', CLIENT_URL: 'http://localhost:5173', MONGODB_URI: uri, JWT_ACCESS_SECRET: SECRET });
// Email settings are checked for shape at startup only; nothing is sent to Resend here.
const EMAIL_KEY = 're_test_key_not_real_0123456789';
const production = () => ({
  NODE_ENV: 'production', CLIENT_URL: 'https://app.syncspace.example', TRUST_PROXY: '1', MONGODB_URI: uri, JWT_ACCESS_SECRET: SECRET,
  RESEND_API_KEY: EMAIL_KEY, EMAIL_FROM: 'SyncSpace <no-reply@syncspace.example>',
});
const get = (port, path, headers = {}) => fetch(`http://127.0.0.1:${port}${path}`, { headers });
// A new address each time (no account, so no email is sent): these tests count requests per IP,
// and one address alone would meet the limit per address (3 an hour, authLimits.address) first.
let forgotCount = 0;
const forgot = (port, forwardedFor) => fetch(`http://127.0.0.1:${port}/api/auth/forgot`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(forwardedFor && { 'X-Forwarded-For': forwardedFor }) },
  body: JSON.stringify({ email: `nobody${forgotCount += 1}@syncspace.example` }),
});

describe('a server that starts', () => {
  test('explicit development: starts, and the developer email route is there', async () => {
    const server = await start(development());
    expect(server.ready).toBe(true);
    expect(server.output).toMatch(/Server running on port \d+ \(development\)/);
    expect((await get(server.port, '/api/health')).status).toBe(200);
    const dev = await get(server.port, '/api/dev/emails');
    expect(dev.status).toBe(200);
    expect(await dev.json()).toEqual({ success: true, message: 'OK', data: [] });
    expect(server.output).toContain('Emails: kept in memory at GET /api/dev/emails, not sent (RESEND_API_KEY and EMAIL_FROM are not set). Set both to send through Resend.');
    expect(server.output).toContain('Due-date reminders: 3, 1 and 0 days before the due date, from 08:00 UTC.');
    expect(server.output).toContain('File attachments: off (no CLOUDINARY_* settings).');
  });

  test('due-date reminder settings are used, and the job stops cleanly with the server', async () => {
    const server = await start({ ...development(), DUE_REMINDER_DAYS: '2,0', DUE_REMINDER_HOUR: '18', DUE_REMINDER_TIME_ZONE: 'Asia/Kolkata' });
    expect(server.ready).toBe(true);
    expect(server.output).toContain('Due-date reminders: 2 and 0 days before the due date, from 18:00 Asia/Kolkata.');
    const exited = new Promise((resolve) => { server.child.once('exit', resolve); });
    server.child.kill('SIGTERM');
    await exited;
    expect(server.output).not.toMatch(/Due-date reminders failed|Closing the (server|database connection) failed/);
  });

  test('development with RESEND_API_KEY and EMAIL_FROM: starts and says emails go through Resend, never printing the key', async () => {
    const server = await start({ ...development(), RESEND_API_KEY: EMAIL_KEY, EMAIL_FROM: 'SyncSpace <no-reply@syncspace.example>' });
    expect(server.ready).toBe(true);
    expect(server.output).toContain('Emails: sent through Resend.');
    expect(server.output).not.toContain('kept in memory');
    expect(server.output).not.toContain(EMAIL_KEY);
  });

  test('all three Cloudinary settings: starts with attachments on, never printing the secret', async () => {
    const server = await start({ ...development(), CLOUDINARY_CLOUD_NAME: 'team3', CLOUDINARY_API_KEY: '1234', CLOUDINARY_API_SECRET: 'cloudinary-secret-not-real' });
    expect(server.ready).toBe(true);
    expect(server.output).toContain('File attachments: on (Cloudinary).');
    expect(server.output).not.toContain('cloudinary-secret-not-real');
  });

  test('development with only the key set: starts, keeps emails in memory and says EMAIL_FROM is missing', async () => {
    const server = await start({ ...development(), RESEND_API_KEY: EMAIL_KEY });
    expect(server.ready).toBe(true);
    expect(server.output).toContain('Emails: kept in memory at GET /api/dev/emails, not sent (RESEND_API_KEY is set but EMAIL_FROM is not). Set both to send through Resend.');
    expect(server.output).not.toContain(EMAIL_KEY);
  });

  test('explicit production with valid settings: starts, with no developer route and a secure refresh cookie', async () => {
    const user = await User.create({
      name: 'Prod Test', firstName: 'Prod', initials: 'PT', email: `prod${Date.now()}@team3.dev`,
      passwordHash: await hashPassword(PASSWORD), color: 'var(--user-1)', verified: true,
    });
    const server = await start(production());
    expect(server.ready).toBe(true);
    expect(server.output).toMatch(/Server running on port \d+ \(production\)/);
    expect((await get(server.port, '/api/health')).status).toBe(200);
    const dev = await get(server.port, '/api/dev/emails');
    expect(dev.status).toBe(404);
    expect(await dev.json()).toEqual({ success: false, message: 'Route not found: GET /api/dev/emails' });

    const login = await fetch(`http://127.0.0.1:${server.port}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: user.email, password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.getSetCookie().find((c) => c.startsWith('syncspace_refresh='));
    expect(cookie).toMatch(/; HttpOnly/i);
    expect(cookie).toMatch(/; Secure/i);
    expect(cookie).toMatch(/; SameSite=None/i);
    expect(cookie).toMatch(/; Path=\/api\/auth/i);
    expect(server.output).not.toContain('Email is not configured');
    expect(server.output).toContain('Emails: sent through Resend.');
    expect(server.output).not.toContain(EMAIL_KEY);
    expect(server.output).not.toContain(SECRET);
    expect(server.output).not.toContain(uri);
  });

  test('production logs are JSON lines with time, level, environment and service, and never a secret (Phase 21)', async () => {
    const metricsToken = 'metrics-token-not-real-0123456789';
    const server = await start({ ...production(), METRICS_TOKEN: metricsToken });
    expect(server.ready).toBe(true);
    await get(server.port, '/api/health/ready', { 'X-Request-Id': 'probe-0123456789' });
    expect((await (await get(server.port, '/api/nothing?q=private-words')).json()).success).toBe(false);
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    const exited = new Promise((resolve) => { server.child.once('exit', resolve); });
    server.child.kill('SIGTERM');
    await exited;
    const lines = server.output.split(/\r?\n/).filter((line) => line.trim());
    const records = lines.map((line) => JSON.parse(line)); // every line is JSON
    for (const record of records) expect(record).toMatchObject({ time: expect.any(String), level: expect.any(String), env: 'production', service: 'syncspace-api', event: expect.any(String) });
    const events = records.map((r) => r.event);
    expect(events).toEqual(expect.arrayContaining(['startup.monitoring', 'startup.email', 'startup.reminders', 'startup.attachments', 'server.lifecycle', 'http.request']));
    expect(records.find((r) => r.event === 'startup.monitoring').msg).toContain('Metrics endpoint: on.');
    expect(records.find((r) => r.event === 'http.request' && r.status === 404)).toMatchObject({ route: null, path: '/api/nothing' });
    // The shutdown's own lines are checked in lifecycle.test.js: on Windows, kill('SIGTERM') ends a
    // child process without running its signal handler, so a graceful shutdown cannot be seen here.
    for (const secret of [SECRET, EMAIL_KEY, metricsToken, 'private-words', uri]) expect(server.output).not.toContain(secret);
  });

  test('development logs are readable lines', async () => {
    const server = await start(development());
    expect(server.ready).toBe(true);
    expect(server.output).toMatch(/^\d\d:\d\d:\d\d\.\d{3} INFO  Server running on port \d+ \(development\)/m);
  });

  test('without REDIS_URL: starts as one instance, as before, and says so (Redis Phase B)', async () => {
    const server = await start(development());
    expect(server.ready).toBe(true);
    expect(server.output).toContain('Redis: off (no REDIS_URL); running as one instance.');
    expect((await (await get(server.port, '/api/health/ready')).json()).data).toMatchObject({ status: 'ready', redis: 'not-configured' });
  });

  test('an unreachable Redis does not stop startup or readiness, and its URL is never printed (Redis Phase B)', async () => {
    const hidden = 'Hidden-Redis-Pa55word';
    const server = await start({ ...development(), REDIS_URL: `redis://cache-user:${hidden}@127.0.0.1:1` });
    expect(server.ready).toBe(true);
    expect(server.output).toContain('starting without it and retrying in the background');
    const ready = await get(server.port, '/api/health/ready');
    expect(ready.status).toBe(200);
    expect((await ready.json()).data).toMatchObject({ status: 'ready', database: 'connected', redis: 'reconnecting' });
    for (const part of [hidden, 'cache-user', '127.0.0.1:1']) expect(server.output).not.toContain(part);
  });

  test('explicit test mode starts too, without the developer route', async () => {
    const server = await start({ ...development(), NODE_ENV: 'test' });
    expect(server.ready).toBe(true);
    expect((await get(server.port, '/api/dev/emails')).status).toBe(404);
  });
});

describe('client addresses behind proxies (rate limits)', () => {
  test('TRUST_PROXY=1: the address the proxy appended counts, never what the client wrote before it', async () => {
    const server = await start(production());
    // The email limit is 5 per 15 minutes per address. A client that varies the left part of
    // X-Forwarded-For still has the same real address, appended by the one trusted proxy.
    for (let i = 0; i < 5; i += 1) expect((await forgot(server.port, `10.0.0.${i}, 203.0.113.9`)).status).toBe(200);
    const blocked = await forgot(server.port, '198.51.100.250, 203.0.113.9');
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({ success: false, message: 'Too many requests. Please try again later.' });
    // Another real client is counted separately.
    expect((await forgot(server.port, '198.51.100.7')).status).toBe(200);
  });

  test('TRUST_PROXY=0: X-Forwarded-For is ignored, so a client cannot spread its requests over made-up addresses', async () => {
    const server = await start({ ...production(), TRUST_PROXY: '0' });
    for (let i = 0; i < 5; i += 1) expect((await forgot(server.port, `10.0.1.${i}`)).status).toBe(200);
    expect((await forgot(server.port, '10.0.1.99')).status).toBe(429);
    expect((await forgot(server.port)).status).toBe(429);
  });

  test('development believes no proxy unless TRUST_PROXY says so', async () => {
    const server = await start(development());
    for (let i = 0; i < 5; i += 1) expect((await forgot(server.port, `10.0.2.${i}`)).status).toBe(200);
    expect((await forgot(server.port, '10.0.2.99')).status).toBe(429);
  });
});

describe('a server that refuses to start', () => {
  const refuses = async (vars, message) => {
    const result = await start(vars);
    expect(result.ready).toBe(false);
    expect(result.code).toBe(1);
    expect(result.output).toContain(message);
    expect(result.output).not.toMatch(/Server running/);
    return result.output;
  };

  test('NODE_ENV missing: never falls back to development', async () => {
    await refuses({ ...production(), NODE_ENV: '' }, 'NODE_ENV is not set.');
    await refuses({ ...development(), NODE_ENV: '' }, 'NODE_ENV is not set.');
  });

  test.each(['Production', 'prod', 'staging'])('NODE_ENV "%s"', async (value) => {
    const output = await refuses({ ...production(), NODE_ENV: value }, 'NODE_ENV must be exactly "development", "production" or "test".');
    expect(output).not.toContain(SECRET);
  });

  test('production without TRUST_PROXY, or with one that would believe any header', async () => {
    await refuses({ ...production(), TRUST_PROXY: '' }, 'TRUST_PROXY is not set.');
    await refuses({ ...production(), TRUST_PROXY: 'true' }, 'TRUST_PROXY must be a whole number of proxies from 0 to 10.');
  });

  test('production without email settings, or with an unusable sender: refused, naming the settings and never printing the key', async () => {
    await refuses({ ...production(), RESEND_API_KEY: '', EMAIL_FROM: '' }, 'Email is not configured: set RESEND_API_KEY and EMAIL_FROM.');
    await refuses({ ...production(), RESEND_API_KEY: '' }, 'Email is not configured: set RESEND_API_KEY.');
    await refuses({ ...production(), EMAIL_FROM: '  ' }, 'Email is not configured: set EMAIL_FROM.');
    const output = await refuses({ ...production(), EMAIL_FROM: 'SyncSpace' }, 'EMAIL_FROM must be an address');
    expect(output).not.toContain(EMAIL_KEY);
  });

  test('an unusable due-date reminder setting: refused, naming it', async () => {
    await refuses({ ...development(), DUE_REMINDER_TIME_ZONE: 'IST' }, 'DUE_REMINDER_TIME_ZONE must be an IANA time zone');
    await refuses({ ...production(), DUE_REMINDER_DAYS: '1,1' }, 'DUE_REMINDER_DAYS must be');
    await refuses({ ...development(), DUE_REMINDER_HOUR: '24' }, 'DUE_REMINDER_HOUR must be a whole hour from 0 to 23.');
  });

  test('unusable logging or metrics settings: refused, naming them and never printing the token (Phase 21)', async () => {
    await refuses({ ...development(), LOG_LEVEL: 'verbose' }, 'LOG_LEVEL must be debug, info, warn, error or silent.');
    await refuses({ ...production(), LOG_FORMAT: 'xml' }, 'LOG_FORMAT must be json or pretty.');
    const output = await refuses({ ...production(), METRICS_TOKEN: 'too-short-token' }, 'METRICS_TOKEN must be at least 24 characters');
    expect(output).not.toContain('too-short-token');
  });

  test('only some Cloudinary settings: refused, naming the missing ones and never printing the secret', async () => {
    const output = await refuses({ ...development(), CLOUDINARY_API_SECRET: 'cloudinary-secret-not-real' }, 'CLOUDINARY_CLOUD_NAME and CLOUDINARY_API_KEY are not set.');
    expect(output).not.toContain('cloudinary-secret-not-real');
  });

  test('development set to send through Resend with an unusable sender: refused, never printing the key', async () => {
    const output = await refuses({ ...development(), RESEND_API_KEY: EMAIL_KEY, EMAIL_FROM: 'SyncSpace' }, 'EMAIL_FROM must be an address');
    expect(output).not.toContain(EMAIL_KEY);
  });

  test('an unusable REDIS_URL: refused before connecting, naming it and never printing it (Redis Phase B)', async () => {
    const output = await refuses({ ...development(), REDIS_URL: 'https://cache-user:Hidden-Redis-Pa55word@cache.example' }, 'REDIS_URL must start with redis:// or rediss://');
    expect(output).not.toContain('Hidden-Redis-Pa55word');
    expect(output).not.toContain('cache.example');
  });

  test('production with an http CLIENT_URL', async () => {
    await refuses({ ...production(), CLIENT_URL: 'http://app.syncspace.example' }, 'CLIENT_URL must be an https URL in production');
  });

  test('production with a short JWT_ACCESS_SECRET: refused without printing it', async () => {
    const weak = 'weak-Visible-Secret-42';
    const output = await refuses({ ...production(), JWT_ACCESS_SECRET: weak }, 'JWT_ACCESS_SECRET must be at least 32 characters.');
    expect(output).not.toContain(weak);
  });

  test('production without MONGODB_URI, or with one that cannot connect: refused without printing it', async () => {
    await refuses({ ...production(), MONGODB_URI: '' }, 'MONGODB_URI is not set.');
    const unreachable = 'mongodb://admin:Hidden-Pa55word@127.0.0.1:1/syncspace?serverSelectionTimeoutMS=300';
    const output = await refuses({ ...production(), MONGODB_URI: unreachable }, 'Server failed to start: Could not connect to MongoDB');
    expect(output).not.toContain('Hidden-Pa55word');
  });
});
