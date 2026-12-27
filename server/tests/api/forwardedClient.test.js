import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { QrLoginSession } from '../../src/models/index.js';
import { captureLogs } from '../../src/utils/logger.js';
import { hashToken } from '../../src/utils/tokenHash.js';
import { useTestDatabase } from '../setup/database.js';

// The client's address behind the Cloudflare Pages /api forwarder (src/middleware/forwardedClient.js):
// X-SyncSpace-Client-IP is believed only with the shared FORWARDER_SECRET in X-SyncSpace-Forwarder,
// and both headers are always removed. Against the real app, MongoDB and Socket.io.
//
// FORWARDER_SECRET is read when src/config/env.js is first loaded, so it is set before anything that
// loads it (the app, the rate limiters, the test helpers) is imported, dynamically, below.
const FORWARDER_SECRET = 'forwarder-test-secret-not-real-0123456789-abcdef';
process.env.FORWARDER_SECRET = FORWARDER_SECRET;

const { default: app } = await import('../../src/app.js');
const { readEnv, env, MIN_FORWARDER_SECRET_LENGTH } = await import('../../src/config/env.js');
const { createRateLimiter, rateLimitStores } = await import('../../src/middleware/rateLimiter.js');
const { forwardedClient, FORWARDER_HEADER, CLIENT_IP_HEADER } = await import('../../src/middleware/forwardedClient.js');
const { CLIENT_URL, PASSWORD, SECRET, connected, person, serverSocket, signIn, startRealtimeServer, workspaceOf } = await import('../realtime/helpers.js');
const { hashPassword } = await import('../../src/services/auth/passwords.js');

process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

const LOOPBACK = /^(::ffff:)?127\.0\.0\.1$/; // supertest connects from this machine
const ERL_CODE = /ERR_ERL_/;
const forwarded = (ip, secret = FORWARDER_SECRET) => ({ [FORWARDER_HEADER]: secret, [CLIENT_IP_HEADER]: ip });

beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
});

// The address stored for a new QR sign-in code (the one the approving phone is shown): req.ip.
async function qrAddress(headers = {}) {
  const response = await request(app).post('/api/auth/qr').set('Origin', CLIENT_URL).set(headers).expect(201);
  const stored = await QrLoginSession.findOne({ tokenHash: hashToken(response.body.data.token) }).lean();
  return { ip: stored.requester.ip, token: response.body.data.token };
}

// "Forgot password" for an unknown email (nothing is sent): counted per address, 5 per 15 minutes.
let forgotCount = 0;
const forgot = (headers = {}) => request(app).post('/api/auth/forgot').set(headers)
  .send({ email: `nobody${forgotCount += 1}@syncspace.example` });

describe('settings (FORWARDER_SECRET)', () => {
  const DEV = { NODE_ENV: 'development', CLIENT_URL: 'http://localhost:5173' };

  test('optional: unset or blank means no forwarder is believed', () => {
    expect(readEnv(DEV).forwarderSecret).toBeUndefined();
    expect(readEnv({ ...DEV, FORWARDER_SECRET: '' }).forwarderSecret).toBeUndefined();
  });

  test(`at least ${MIN_FORWARDER_SECRET_LENGTH} visible ASCII characters when set`, () => {
    const ok = 'x'.repeat(MIN_FORWARDER_SECRET_LENGTH);
    expect(readEnv({ ...DEV, FORWARDER_SECRET: ok }).forwarderSecret).toBe(ok);
    expect(() => readEnv({ ...DEV, FORWARDER_SECRET: ok.slice(1) })).toThrow(`FORWARDER_SECRET must be at least ${MIN_FORWARDER_SECRET_LENGTH} characters when set.`);
    for (const value of [`${ok} `, ` ${ok}`, `${ok}\n`, `${ok}\u00e9`, `${ok.slice(16)} ${ok.slice(16)}`]) {
      expect(() => readEnv({ ...DEV, FORWARDER_SECRET: value })).toThrow('FORWARDER_SECRET may contain only visible ASCII characters');
    }
  });

  test('a refused value is never repeated in the message', () => {
    for (const value of ['Sup3r-Secret-Value', `Sup3r-Secret-Value ${'y'.repeat(40)}`]) {
      let message;
      try { readEnv({ ...DEV, FORWARDER_SECRET: value }); } catch (error) { message = error.message; }
      expect(message).toBeDefined();
      expect(message).not.toContain('Sup3r-Secret-Value');
    }
  });

  test('kept out of anything that prints or serialises the settings', () => {
    expect(env.forwarderSecret).toBe(FORWARDER_SECRET);
    expect(Object.keys(env)).not.toContain('forwarderSecret');
    expect(JSON.stringify(env)).not.toContain(FORWARDER_SECRET);
    expect(JSON.stringify({ ...env })).not.toContain(FORWARDER_SECRET);
  });
});

describe('the forwarded address is believed with the right secret', () => {
  test('IPv4 and IPv6: QR sign-in stores the person\'s own address', async () => {
    expect((await qrAddress(forwarded('203.0.113.7'))).ip).toBe('203.0.113.7');
    expect((await qrAddress(forwarded('2001:db8::5'))).ip).toBe('2001:db8::5');
  });

  test('the approving phone is shown the forwarded address, not the forwarder\'s', async () => {
    const owner = await person('Priyanka', 2, await hashPassword(PASSWORD));
    await workspaceOf(owner, 'space-priyanka');
    const token = await signIn(owner);
    const { token: qrToken } = await qrAddress(forwarded('198.51.100.23'));
    const scan = await request(app).post('/api/auth/qr/scan').set('Authorization', `Bearer ${token}`).send({ token: qrToken }).expect(200);
    expect(scan.body.data.ip).toBe('198.51.100.23');
  });

  test('two forwarded addresses are counted separately by the rate limits', async () => {
    for (let i = 0; i < 5; i += 1) expect((await forgot(forwarded('203.0.113.10'))).status).toBe(200);
    const blocked = await forgot(forwarded('203.0.113.10'));
    expect(blocked.status).toBe(429);
    expect(blocked.body).toEqual({ success: false, message: 'Too many requests. Please try again later.' });
    // Another person behind the same forwarder still has their own allowance.
    expect((await forgot(forwarded('203.0.113.11'))).status).toBe(200);
    // So does a request that reaches the API directly (the connection's own address).
    expect((await forgot()).status).toBe(200);
  });

  test('IPv6 addresses are counted per /56 network, as express-rate-limit does for any IPv6 client', async () => {
    for (let i = 0; i < 5; i += 1) expect((await forgot(forwarded(`2001:db8:0:1${i}::1`))).status).toBe(200);
    expect((await forgot(forwarded('2001:db8:0:ff::9'))).status).toBe(429); // same /56
    expect((await forgot(forwarded('2001:db8:0:100::1'))).status).toBe(200); // another /56
  });

  test('the security log records the forwarded address for a failed login', async () => {
    const logs = captureLogs({ level: 'debug' });
    try {
      await request(app).post('/api/auth/login').set(forwarded('203.0.113.44')).send({ email: 'nobody@syncspace.example', password: 'wrong-password-123' }).expect(401);
    } finally { logs.stop(); }
    const failed = logs.records.find((record) => record.event === 'auth.login_failed');
    expect(failed).toMatchObject({ security: true, ip: '203.0.113.44' });
  });
});

describe('the forwarded address is ignored otherwise', () => {
  test('no secret, an empty one, or a wrong one: the connection\'s own address counts', async () => {
    const attempts = [
      { [CLIENT_IP_HEADER]: '203.0.113.7' },
      forwarded('203.0.113.7', ''),
      forwarded('203.0.113.7', 'wrong'),
      forwarded('203.0.113.7', FORWARDER_SECRET.replace(/.$/, (c) => (c === 'f' ? 'e' : 'f'))), // same length
      forwarded('203.0.113.7', FORWARDER_SECRET.slice(0, -1)),
      forwarded('203.0.113.7', `${FORWARDER_SECRET}x`),
      forwarded('203.0.113.7', FORWARDER_SECRET.toUpperCase()),
    ];
    for (const headers of attempts) expect((await qrAddress(headers)).ip).toMatch(LOOPBACK);
  });

  test('the secret sent twice (two headers joined into one value) is not the secret', async () => {
    const response = await request(app).post('/api/auth/qr').set('Origin', CLIENT_URL)
      .set(FORWARDER_HEADER, [FORWARDER_SECRET, FORWARDER_SECRET]).set(CLIENT_IP_HEADER, '203.0.113.7').expect(201);
    const stored = await QrLoginSession.findOne({ tokenHash: hashToken(response.body.data.token) }).lean();
    expect(stored.requester.ip).toMatch(LOOPBACK);
  });

  test.each([
    ['empty', ''],
    ['not an address', 'not-an-ip'],
    ['a list', '203.0.113.7, 198.51.100.1'],
    ['out of range', '999.1.1.1'],
    ['with a port', '203.0.113.7:443'],
    ['IPv6 with a zone', 'fe80::1%eth0'],
    ['IPv6 in brackets', '[2001:db8::5]'],
    ['too long', `${'1'.repeat(200)}`],
  ])('a forwarded address that is %s, even with the right secret', async (_, value) => {
    expect((await qrAddress(forwarded(value))).ip).toMatch(LOOPBACK);
  });

  test('a client calling the API directly cannot spread its requests over made-up addresses', async () => {
    // TRUST_PROXY is 0 in tests: neither the private headers without the secret nor X-Forwarded-For count.
    for (let i = 0; i < 5; i += 1) {
      const status = (await forgot({ [CLIENT_IP_HEADER]: `10.9.0.${i}`, [FORWARDER_HEADER]: `guess-${i}`, 'X-Forwarded-For': `10.8.0.${i}` })).status;
      expect(status).toBe(200);
    }
    expect((await forgot({ [CLIENT_IP_HEADER]: '10.9.0.99', 'X-Forwarded-For': '10.8.0.99' })).status).toBe(429);
    expect((await forgot()).status).toBe(429);
  });
});

describe('TRUST_PROXY still decides when the forwarder is not believed', () => {
  afterEach(() => { app.set('trust proxy', env.trustProxy); });

  test('TRUST_PROXY=1: without the secret, the address the trusted proxy appended counts', async () => {
    app.set('trust proxy', 1);
    expect((await qrAddress({ 'X-Forwarded-For': '10.0.0.1, 198.51.100.20' })).ip).toBe('198.51.100.20');
    expect((await qrAddress({ 'X-Forwarded-For': '198.51.100.20', ...forwarded('203.0.113.7', 'wrong') })).ip).toBe('198.51.100.20');
    expect((await qrAddress({ 'X-Forwarded-For': '198.51.100.20', ...forwarded('not-an-ip') })).ip).toBe('198.51.100.20');
  });

  test('TRUST_PROXY=1: with the secret, the forwarded address counts (the proxy\'s would be the forwarder\'s)', async () => {
    app.set('trust proxy', 1);
    expect((await qrAddress({ 'X-Forwarded-For': '2a06:98c0:3600::103', ...forwarded('203.0.113.7') })).ip).toBe('203.0.113.7');
  });

  test('TRUST_PROXY=0: the connection\'s own address, as before', async () => {
    expect((await qrAddress({ 'X-Forwarded-For': '198.51.100.20' })).ip).toMatch(LOOPBACK);
  });
});

describe('the private headers', () => {
  // A small app with only this middleware, to see what reaches the routes after it.
  const seen = (secret) => {
    const probe = express();
    probe.use(forwardedClient({ secret }));
    probe.get('/', (req, res) => res.json({ ip: req.ip, headers: req.headers, rawHeaders: req.rawHeaders }));
    return probe;
  };

  test.each([
    ['believed', FORWARDER_SECRET, '203.0.113.7'],
    ['wrong secret', 'wrong', LOOPBACK],
    ['no forwarder configured', undefined, LOOPBACK],
  ])('are removed before any route sees them (%s)', async (_, configured, expectedIp) => {
    const response = await request(seen(configured)).get('/').set('X-SyncSpace-Forwarder', FORWARDER_SECRET).set('X-SyncSpace-Client-IP', '203.0.113.7').expect(200);
    if (typeof expectedIp === 'string') expect(response.body.ip).toBe(expectedIp);
    else expect(response.body.ip).toMatch(expectedIp);
    expect(Object.keys(response.body.headers)).not.toEqual(expect.arrayContaining([FORWARDER_HEADER]));
    expect(response.body.headers[FORWARDER_HEADER]).toBeUndefined();
    expect(response.body.headers[CLIENT_IP_HEADER]).toBeUndefined();
    expect(response.body.rawHeaders.map((h) => h.toLowerCase())).not.toEqual(expect.arrayContaining([FORWARDER_HEADER]));
    expect(response.body.rawHeaders.map((h) => h.toLowerCase())).not.toEqual(expect.arrayContaining([CLIENT_IP_HEADER]));
    expect(JSON.stringify(response.body)).not.toContain(FORWARDER_SECRET);
  });

  test('without a forwarder configured, even the right-looking pair is ignored', async () => {
    const response = await request(seen(undefined)).get('/').set(forwarded('203.0.113.7')).expect(200);
    expect(response.body.ip).toMatch(LOOPBACK);
  });

  test('the secret appears in no log record, response body or response header', async () => {
    const logs = captureLogs({ level: 'debug' });
    const responses = [];
    try {
      responses.push(await request(app).get('/api/health').set(forwarded('203.0.113.7')));
      responses.push(await request(app).get('/api/no-such-route').set(forwarded('203.0.113.7')));
      responses.push(await request(app).post('/api/auth/login').set(forwarded('203.0.113.7')).send({ email: 'nobody@syncspace.example', password: 'wrong-password-123' }));
      responses.push(await request(app).post('/api/auth/login').set(forwarded('203.0.113.7')).send('{not json').set('Content-Type', 'application/json'));
      responses.push(await request(app).post('/api/auth/qr').set('Origin', 'https://evil.example').set(forwarded('203.0.113.7')));
      responses.push(await request(app).post('/api/auth/qr').set('Origin', CLIENT_URL).set(forwarded('not-an-ip')));
    } finally { logs.stop(); }
    expect(responses.map((r) => r.status)).toEqual([200, 404, 401, 400, 403, 201]);
    expect(logs.records.length).toBeGreaterThan(0);
    expect(logs.text()).not.toContain(FORWARDER_SECRET);
    for (const response of responses) {
      expect(response.text).not.toContain(FORWARDER_SECRET);
      expect(JSON.stringify(response.headers)).not.toContain(FORWARDER_SECRET);
    }
  });
});

describe('express-rate-limit sees a valid address', () => {
  // express-rate-limit checks req.ip once per limiter, on its first request, and reports problems
  // (ERR_ERL_*) on the console, so each case uses a limiter that has never counted a request.
  const limitedApp = (name) => {
    const probe = express();
    probe.set('trust proxy', 0);
    probe.use(forwardedClient({ secret: FORWARDER_SECRET }));
    probe.use(createRateLimiter({ name, limit: 1, windowMs: 60_000 }));
    probe.get('/', (req, res) => res.json({ ip: req.ip }));
    return probe;
  };

  test.each([
    ['IPv4', 'forwarder-erl-v4', '203.0.113.7'],
    ['IPv6', 'forwarder-erl-v6', '2001:db8::5'],
    ['ignored (wrong secret)', 'forwarder-erl-ignored', null],
  ])('%s: no validation warning, and the limit applies to that address', async (_, name, ip) => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const probe = limitedApp(name);
      const headers = ip ? forwarded(ip) : forwarded('203.0.113.7', 'wrong');
      const first = await request(probe).get('/').set(headers).expect(200);
      if (ip) expect(first.body.ip).toBe(ip);
      else expect(first.body.ip).toMatch(LOOPBACK);
      await request(probe).get('/').set(headers).expect(429);
      if (ip) await request(probe).get('/').set(forwarded(ip === '203.0.113.7' ? '203.0.113.8' : '2001:db8:1::5')).expect(200);
      const reported = [...error.mock.calls, ...warn.mock.calls].flat().map((arg) => `${arg?.code ?? ''} ${String(arg)}`);
      expect(reported.filter((text) => ERL_CODE.test(text))).toEqual([]);
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });
});

describe('Socket.io is unaffected', () => {
  let rt;
  beforeEach(async () => { rt = await startRealtimeServer(); });
  afterEach(async () => { await rt.stop(); });

  test('connects with or without the headers; its address is always the connection\'s own', async () => {
    const owner = await person('Aadarsh', 3, await hashPassword(PASSWORD));
    await workspaceOf(owner, 'space-aadarsh');
    const token = await signIn(owner);

    const plain = await connected(rt.connect({ token }));
    const withHeaders = await connected(rt.connect({ token }, { extraHeaders: forwarded('203.0.113.7') }));
    for (const client of [plain, withHeaders]) {
      const socket = await serverSocket(rt.realtime, client);
      expect(socket).toBeDefined();
      expect(socket.handshake.address).toMatch(LOOPBACK);
      expect(socket.handshake.address).not.toBe('203.0.113.7');
    }
  });
});
