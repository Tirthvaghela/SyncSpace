import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import app from '../../src/app.js';
import { readMonitoringConfig } from '../../src/config/monitoring.js';
import { errorHandler } from '../../src/middleware/errorHandler.js';
import { requestContext, requestIdFrom } from '../../src/middleware/requestContext.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Membership, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { reportError, useErrorProvider } from '../../src/services/errorReporter.js';
import { HttpError } from '../../src/utils/httpError.js';
import { captureLogs, configureLogger, droppedLogs, logger, scrub } from '../../src/utils/logger.js';
import { counterValue, metricsSnapshot, resetMetrics } from '../../src/utils/metrics.js';
import { useTestDatabase } from '../setup/database.js';

// Structured logs, request IDs, error reporting and the metrics endpoint (Phase 21).
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(60_000);

let logs;
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  resetMetrics();
  logs = captureLogs();
});
afterEach(() => {
  logs.stop(); // back to the test setup's logger (tests/setup/testEnv.js)
  useErrorProvider(null);
  delete process.env.METRICS_TOKEN;
  jest.restoreAllMocks();
});
const events = (name) => logs.records.filter((r) => r.event === name);
const throwing = (error) => express().use(requestContext).get('/boom', () => { throw error; }).use(errorHandler);

describe('records', () => {
  test('every record has time, level, environment, service, event and message; context and fields follow', () => {
    logger.info('job.done', 'Did the thing', { count: 3 });
    expect(logs.records[0]).toEqual({ time: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), level: 'info', env: 'test', service: 'syncspace-api', event: 'job.done', msg: 'Did the thing', count: 3 });
    expect(JSON.parse(logs.lines[0])).toEqual(logs.records[0]);
  });

  test('levels below the configured one are not written', () => {
    logs.stop();
    logs = captureLogs({ level: 'warn' });
    logger.debug('a', 'a');
    logger.info('b', 'b');
    logger.warn('c', 'c');
    logger.error('d', 'd');
    expect(logs.records.map((r) => r.level)).toEqual(['warn', 'error']);
  });

  test('pretty format is one readable line, with the error and its stack below for errors', () => {
    logs.stop();
    logs = captureLogs({ format: 'pretty' });
    logger.info('http.request', 'GET /api/boards 200 3ms', { requestId: 'req-12345678', status: 200 });
    logger.error('job.failed', 'Job failed', { error: new Error('disk full') });
    expect(logs.lines[0]).toMatch(/^\d\d:\d\d:\d\d\.\d{3} INFO  GET \/api\/boards 200 3ms {2}requestId=req-12345678 status=200$/);
    expect(logs.lines[1]).toMatch(/^.* ERROR Job failed {2}error=Error: disk full\n\s+at /);
  });

  test('sensitive fields are redacted at any depth, and secrets are scrubbed from strings', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl';
    logger.info('x', `token ${jwt} and Bearer abc.def`, {
      password: 'hunter2', accessToken: jwt, tokenHash: 'abc', cookie: 'refresh=1', headers: { authorization: 'Bearer x', 'x-ok': 'fine' },
      q: 'private words', cursor: 'c', text: 'note content', body: { a: 1 }, apiSecret: 's', api_key: 'k', signature: 'sig',
      nested: { deeper: { refreshToken: 'r' } },
      link: 'https://api.cloudinary.com/v1_1/x/image/download?public_id=p&signature=abcdef&api_key=1234&expires_at=99',
      path: '/api/invites/0123456789abcdefSECRET/accept', db: 'mongodb+srv://user:pa55@cluster0.example.net/x',
    });
    const line = logs.lines[0];
    for (const secret of [jwt, 'hunter2', 'refresh=1', 'private words', 'note content', 'abcdef', '1234', 'SECRET', 'pa55', 'Bearer abc', 'Bearer x', '"r"']) expect(line).not.toContain(secret);
    expect(logs.records[0]).toMatchObject({
      password: '[redacted]', accessToken: '[redacted]', headers: { authorization: '[redacted]', 'x-ok': 'fine' }, q: '[redacted]', text: '[redacted]',
      nested: { deeper: { refreshToken: '[redacted]' } }, path: '/api/invites/<token>/accept',
    });
    expect(logs.records[0].msg).toBe('token [jwt] and Bearer [redacted]');
  });

  test('errors are described by name, message, code and status; long strings are cut; cycles and buffers are safe', () => {
    const cyclic = { name: 'loop' };
    cyclic.self = cyclic;
    logger.warn('x', 'x'.repeat(2000), { error: Object.assign(new Error('E11000 duplicate key'), { code: 11000 }), cyclic, bytes: Buffer.alloc(10) });
    const [record] = logs.records;
    expect(record.error).toEqual({ name: 'Error', message: 'E11000 duplicate key', code: 11000 });
    expect(record.msg).toHaveLength(1001);
    expect(record.cyclic).toEqual({ name: 'loop', self: '[…]' });
    expect(record.bytes).toBe('[10 bytes]');
  });

  test('a failing log output never throws, and is counted', () => {
    logs.stop();
    configureLogger({ level: 'debug', sink: () => { throw new Error('disk full'); } });
    const before = droppedLogs();
    expect(() => logger.error('x', 'x')).not.toThrow();
    expect(droppedLogs()).toBe(before + 1);
  });

  test('scrub leaves ordinary text alone', () => {
    expect(scrub('Could not save a note (64f0c0ffee0123456789abcd): connection reset')).toBe('Could not save a note (64f0c0ffee0123456789abcd): connection reset');
  });
});

describe('Phase 22 review: further leaks and failures', () => {
  test('database errors never put personal values in a log: duplicate keys, cast inputs, email addresses', () => {
    const duplicate = Object.assign(new Error('E11000 duplicate key error collection: syncspace.users index: email_1 dup key: { email: "mimansa@team3.dev" }'), { code: 11000 });
    const cast = new Error('Cast to ObjectId failed for value "my secret search words" (type string) at path "_id" for model "Note"');
    logger.error('x', 'Signup failed for priyanka@team3.dev', { error: duplicate, detail: cast.message, masked: 'a***@team3.dev' });
    const line = logs.lines[0];
    for (const leak of ['mimansa@team3.dev', 'priyanka@team3.dev', 'my secret search words']) expect(line).not.toContain(leak);
    expect(logs.records[0].error.message).toBe('E11000 duplicate key error collection: syncspace.users index: email_1 dup key: { [redacted] }');
    expect(logs.records[0].detail).toBe('Cast to ObjectId failed for value [redacted] (type string) at path "_id" for model "Note"');
    expect(logs.records[0].msg).toBe('Signup failed for [email]');
    expect(logs.records[0].masked).toBe('a***@team3.dev'); // already masked by the email service
  });

  test('sensitive fields inside arrays and errors inside objects are redacted too', () => {
    logger.info('x', 'x', { items: [{ token: 'abc123', id: 1 }, { nested: [{ password: 'pw' }] }], wrapped: { error: new Error('boom Bearer xyz.abc') } });
    expect(logs.records[0].items).toEqual([{ token: '[redacted]', id: 1 }, { nested: [{ password: '[redacted]' }] }]);
    expect(logs.records[0].wrapped.error).toEqual({ name: 'Error', message: 'boom Bearer [redacted]' });
  });

  test('a log pipe that closes (EPIPE) never ends the process', () => {
    expect(() => process.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();
    expect(() => process.stderr.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();
  });

  test('metric route labels are templates, whatever the ids, and their number is bounded', async () => {
    process.env.METRICS_TOKEN = 'metrics-token-for-tests-0123456789';
    for (const id of ['0123456789abcdef01234567', 'fedcba9876543210fedcba98']) await request(app).get(`/api/notes/${id}`).expect(401);
    const { routes } = metricsSnapshot().http;
    expect(routes['/api/notes/:id']).toMatchObject({ count: 2 });
    expect(JSON.stringify(metricsSnapshot())).not.toMatch(/0123456789abcdef|fedcba98/);
    const { recordRequest } = await import('../../src/utils/metrics.js');
    for (let i = 0; i < 500; i += 1) recordRequest(`/made/up/${i}`, 200, 1);
    expect(Object.keys(metricsSnapshot().http.routes).length).toBeLessThanOrEqual(201);
    expect(metricsSnapshot().http.routes.other.count).toBeGreaterThan(0);
  });

  test('the response header and every log record of a request carry the same ID', async () => {
    const res = await request(app).get('/api/boards').expect(401);
    const id = res.headers['x-request-id'];
    const records = logs.records.filter((r) => r.requestId);
    expect(records.length).toBeGreaterThan(0);
    expect(records.every((r) => r.requestId === id)).toBe(true);
  });
});

describe('request IDs', () => {
  test('a valid incoming X-Request-Id is kept; a missing or unsafe one is replaced by a UUID', () => {
    expect(requestIdFrom('nginx-0f3a9c2e7b1d')).toBe('nginx-0f3a9c2e7b1d');
    for (const bad of [undefined, '', 'short', 'x'.repeat(65), 'has space here', 'line\r\nbreak-injection', '<script>alert(1)</script>', 'üñíçødé-id-12']) {
      expect(requestIdFrom(bad)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
  });

  test('every response carries its request ID, errors and unknown routes included, and the request log has it', async () => {
    const ok = await request(app).get('/api/health').set('X-Request-Id', 'probe-12345678').expect(200);
    expect(ok.headers['x-request-id']).toBe('probe-12345678');
    const missing = await request(app).get('/api/nothing-here?q=secret-words').expect(404);
    expect(missing.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const unauthorized = await request(app).get('/api/boards').set('X-Request-Id', 'bad id with spaces').expect(401);
    expect(unauthorized.headers['x-request-id']).not.toBe('bad id with spaces');
    const [health, notFound, refused] = events('http.request');
    expect(health).toMatchObject({ level: 'debug', requestId: 'probe-12345678', method: 'GET', route: '/api/health', status: 200 });
    expect(notFound).toMatchObject({ level: 'info', requestId: missing.headers['x-request-id'], route: null, path: '/api/nothing-here', status: 404 });
    expect(refused).toMatchObject({ route: '/api/boards', status: 401, requestId: unauthorized.headers['x-request-id'] });
    expect(typeof refused.durationMs).toBe('number');
    expect(logs.text()).not.toContain('secret-words');
  });

  test('the request log names the route template, never the query string, body, headers or tokens in the path', async () => {
    const [owner] = await Promise.all([User.create({ name: 'Tirth Test', firstName: 'Tirth', initials: 'TT', email: 'tirth@team3.dev', passwordHash: await hashPassword(PASSWORD), color: 'var(--user-1)', verified: true })]);
    const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
    await Membership.create({ user: owner._id, workspace: workspace._id, role: 'owner' });
    await User.updateOne({ _id: owner._id }, { activeWorkspace: workspace._id });
    const login = await request(app).post('/api/auth/login').send({ email: owner.email, password: PASSWORD }).expect(200);
    const token = login.body.data.accessToken;
    await request(app).get('/api/search?q=very+private+words&type=notes').set('Authorization', `Bearer ${token}`).expect(200);
    await request(app).get('/api/notes/0123456789abcdef01234567').set('Authorization', `Bearer ${token}`).expect(404);
    await request(app).get('/api/invites/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG').expect(404);
    const requests = events('http.request');
    expect(requests.map((r) => r.route)).toEqual(['/api/auth/login', '/api/search', '/api/notes/:id', '/api/invites/:token']);
    expect(requests[1]).toMatchObject({ status: 200, userId: String(owner._id) });
    const text = logs.text();
    for (const secret of ['private', PASSWORD, token, login.headers['set-cookie'][0].split(';')[0].split('=')[1], 'abcdefghijklmnopqrstuvwxyz']) expect(text).not.toContain(secret);
  });
});

describe('errors', () => {
  test('an unexpected error: 500 with the request ID and no details; reported once, with its stack, to the log and the provider', async () => {
    const provider = jest.fn();
    useErrorProvider(provider);
    const res = await request(throwing(new Error('E11000 mongodb://user:pw@db/x'))).get('/boom').set('X-Request-Id', 'support-12345678').expect(500);
    expect(res.body).toEqual({ success: false, message: 'Internal server error', requestId: 'support-12345678' });
    expect(JSON.stringify(res.body)).not.toMatch(/E11000|stack|at /);
    const [report] = events('error.reported');
    expect(events('error.reported')).toHaveLength(1);
    expect(report).toMatchObject({ level: 'error', requestId: 'support-12345678', method: 'GET', route: '/boom', error: { name: 'Error', message: 'E11000 mongodb://[redacted]@db/x' } });
    expect(report.error.stack).toMatch(/\n\s+at /);
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider.mock.calls[0][0]).toMatchObject({ error: { name: 'Error', message: 'E11000 mongodb://[redacted]@db/x' }, context: { requestId: 'support-12345678', route: '/boom' } });
    expect(counterValue('errors.reported')).toBe(1);
  });

  test('expected errors (validation, sign-in, permission, not found, a deliberate 503) are not reported as failures', async () => {
    for (const error of [new HttpError(400, 'Check the form.'), new HttpError(401, 'Log in.'), new HttpError(403, 'No.'), new HttpError(404, 'Gone.')]) {
      const res = await request(throwing(error)).get('/boom').expect(error.status);
      expect(res.body).toEqual({ success: false, message: error.message });
    }
    await request(throwing(new HttpError(503, 'Search is taking too long.'))).get('/boom').expect(503);
    expect(events('error.reported')).toEqual([]);
    expect(events('http.unavailable')).toHaveLength(1);
    expect(events('http.unavailable')[0]).toMatchObject({ level: 'warn', status: 503 });
  });

  test('the same error object is reported once, however many places see it; a failing provider is logged, never thrown', async () => {
    useErrorProvider(() => { throw new Error('provider down'); });
    const error = new Error('once');
    expect(reportError(error, { source: 'job' })).toBe(true);
    expect(reportError(error, { source: 'again' })).toBe(false);
    reportError('a string was thrown');
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(events('error.reported')).toHaveLength(2);
    expect(events('error.provider_failed')).toHaveLength(2); // both reports went to the failing provider
  });

  test('a request still succeeds when writing its log fails', async () => {
    logs.stop();
    configureLogger({ level: 'debug', sink: () => { throw new Error('stdout closed'); } });
    await request(app).get('/api/health').expect(200);
    await request(throwing(new Error('boom'))).get('/boom').expect(500);
  });
});

describe('GET /api/health/metrics', () => {
  const TOKEN = 'metrics-token-for-tests-0123456789';

  test('not there without METRICS_TOKEN; with it, only for the right bearer token', async () => {
    await request(app).get('/api/health/metrics').expect(404);
    process.env.METRICS_TOKEN = TOKEN;
    await request(app).get('/api/health/metrics').expect(401);
    await request(app).get('/api/health/metrics').set('Authorization', 'Bearer wrong-token-0123456789-abcdef').expect(401);
    await request(app).get('/api/health/metrics').set('Authorization', `Basic ${TOKEN}`).expect(401);
    const res = await request(app).get('/api/health/metrics').set('Authorization', `Bearer ${TOKEN}`).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toMatchObject({
      status: 'ok', uptimeSeconds: expect.any(Number), database: 'connected', realtime: expect.any(String),
      process: { rssMb: expect.any(Number), heapUsedMb: expect.any(Number) },
      http: { requests: expect.any(Number), byStatus: expect.any(Object), latencyMs: expect.any(Object), routes: expect.any(Object) },
      counters: expect.any(Object), jobs: expect.any(Object),
    });
    expect(JSON.stringify(res.body)).not.toContain(TOKEN);
  });

  test('counts requests by status class and route, with latency', async () => {
    process.env.METRICS_TOKEN = TOKEN;
    await request(app).get('/api/nothing').expect(404);
    await request(app).get('/api/boards').expect(401);
    await request(app).get('/api/boards').expect(401);
    const { http } = (await request(app).get('/api/health/metrics').set('Authorization', `Bearer ${TOKEN}`).expect(200)).body.data;
    expect(http.byStatus['4xx']).toBe(3);
    expect(http.routes['/api/boards']).toMatchObject({ count: 2, errors: 0 });
    expect(http.routes.unmatched).toMatchObject({ count: 1 });
    expect(Object.values(http.latencyMs).reduce((a, b) => a + b, 0)).toBe(http.requests);
  });

  test('liveness answers and readiness says not ready while the database is down; metrics show it', async () => {
    process.env.METRICS_TOKEN = TOKEN;
    // ES module exports cannot be spied on, so the health controller takes the database state from a hook.
    const health = await import('../../src/controllers/healthController.js');
    health.useDatabaseState(() => false);
    try {
      await request(app).get('/api/health').expect(200);
      expect((await request(app).get('/api/health/ready').expect(503)).body.data).toMatchObject({ status: 'not-ready', database: 'disconnected' });
      const metrics = await request(app).get('/api/health/metrics').set('Authorization', `Bearer ${TOKEN}`).expect(200);
      expect(metrics.body.data).toMatchObject({ status: 'degraded', database: 'disconnected' });
    } finally {
      health.useDatabaseState(null);
    }
  });

  test('settings: unusable LOG_LEVEL, LOG_FORMAT or METRICS_TOKEN stop the server, never echoing the value', () => {
    expect(readMonitoringConfig({})).toEqual({ level: null, format: null, metricsToken: null });
    expect(readMonitoringConfig({ LOG_LEVEL: 'warn', LOG_FORMAT: 'json', METRICS_TOKEN: TOKEN })).toEqual({ level: 'warn', format: 'json', metricsToken: TOKEN });
    expect(() => readMonitoringConfig({ LOG_LEVEL: 'verbose' })).toThrow('LOG_LEVEL must be debug, info, warn, error or silent.');
    expect(() => readMonitoringConfig({ LOG_FORMAT: 'xml' })).toThrow('LOG_FORMAT must be json or pretty.');
    expect(() => readMonitoringConfig({ METRICS_TOKEN: 'short-secret' })).toThrow(/^METRICS_TOKEN must be at least 24 characters/);
    expect(() => readMonitoringConfig({ METRICS_TOKEN: 'short-secret' })).not.toThrow(/short-secret/);
  });

  test('metrics hold no ids of people, tokens or content', async () => {
    process.env.METRICS_TOKEN = TOKEN;
    await request(app).get('/api/invites/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG').expect(404);
    const snapshot = JSON.stringify(metricsSnapshot());
    expect(snapshot).not.toContain('abcdefghijklmnop');
    expect(snapshot).toContain('/api/invites/:token');
  });
});
