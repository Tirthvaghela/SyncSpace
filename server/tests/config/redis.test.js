import { EventEmitter } from 'node:events';
import request from 'supertest';
import app from '../../src/app.js';
import { useDatabaseState } from '../../src/controllers/healthController.js';
import {
  connectRedis, disconnectRedis, isRedisReady, onRedisStatus, readRedisUrl, reconnectDelay, redisClient, redisState, redisStatus,
  sendRedisCommand,
} from '../../src/config/redis.js';
import { captureLogs } from '../../src/utils/logger.js';
import { gaugeValue, counterValue, resetMetrics } from '../../src/utils/metrics.js';

// The shared Redis connection (src/config/redis.js), against a stand-in for the `redis` client
// that the tests drive by hand. No Redis server is needed; one test uses the real package against
// a closed local port.

const SECRET = 's3cr3t-redis-pass';
const USER = 'syncspace-user';
const HOST = 'cache.internal.example';
const URL_WITH_CREDENTIALS = `redis://${USER}:${SECRET}@${HOST}:6379/0`;

// Behaves like a node-redis 5 client as far as src/config/redis.js uses it: connect() settles once
// the client is ready (or gives up), errors and reconnects arrive as events, close() and destroy()
// end it with 'end'.
class FakeRedis extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.isOpen = false;
    this.isReady = false;
    this.calls = [];
    this.retries = 0;
  }

  connect() {
    this.calls.push('connect');
    if (this.isOpen) return Promise.reject(new Error('Socket already opened'));
    this.isOpen = true;
    return new Promise((resolve, reject) => { this.settle = { resolve, reject }; });
  }

  // The server answers: ready.
  succeed() {
    this.isReady = true;
    this.retries = 0;
    this.emit('connect');
    this.emit('ready');
    this.settle?.resolve(this);
    this.settle = null;
  }

  // An attempt fails: an error, then a retry after the strategy's delay.
  fail(error) {
    const wasReady = this.isReady;
    this.isReady = false;
    this.emit('error', error);
    const delay = this.options.socket.reconnectStrategy(this.retries, error);
    this.retries += 1;
    this.lastDelay = delay;
    if (typeof delay === 'number' && (wasReady || this.settle)) this.emit('reconnecting');
  }

  // Commands, as far as src/config/redis.js sends them: the PING that checks a connection made
  // without a password. `requirePassword` makes it answer as a server that wants AUTH does, and
  // `pingError` as a server refusing for another reason.
  sendCommand(args) {
    this.pings = (this.pings ?? 0) + (args[0] === 'PING' ? 1 : 0);
    if (!this.isReady) return Promise.reject(new Error('The client is closed'));
    if (this.requirePassword) return Promise.reject(new Error('NOAUTH Authentication required.'));
    if (this.pingError) return Promise.reject(this.pingError);
    if (args[0] !== 'PING' && this.commandError) return Promise.reject(this.commandError);
    return Promise.resolve(args[0] === 'PING' ? 'PONG' : 'OK');
  }

  // The client stops for good (a strategy that returns false or an Error).
  giveUp(error) {
    this.isOpen = false;
    this.emit('error', error);
    this.settle?.reject(error);
    this.settle = null;
  }

  async close() {
    this.calls.push('close');
    if (this.hangOnClose) return new Promise(() => {});
    this.end();
    return undefined;
  }

  destroy() {
    this.calls.push('destroy');
    this.end();
    this.settle?.resolve(this);
    this.settle = null;
  }

  end() {
    this.isOpen = false;
    this.isReady = false;
    this.emit('end');
  }
}

// A connection made without a password counts once its PING is answered, a few promise ticks after
// 'ready' (src/config/redis.js, verify): wait for that.
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

function factory() {
  const made = [];
  const createClient = (options) => {
    const client = new FakeRedis(options);
    made.push(client);
    return client;
  };
  return { made, createClient };
}

const connectionError = (code, message = `connect ${code} 10.0.0.5:6379 for ${URL_WITH_CREDENTIALS}`) => Object.assign(new Error(message), { code });
const tick = () => new Promise((resolve) => { setImmediate(resolve); });

let logs;
beforeEach(() => {
  resetMetrics();
  logs = captureLogs({ level: 'debug' });
});
afterEach(async () => {
  await disconnectRedis();
  logs.stop();
  useDatabaseState(null);
});

const expectNoCredentials = (text) => {
  for (const part of [SECRET, USER, HOST, URL_WITH_CREDENTIALS, '10.0.0.5']) expect(text).not.toContain(part);
};

describe('REDIS_URL', () => {
  test.each([undefined, '', '   '])('%p means Redis is off', (value) => {
    expect(readRedisUrl(value)).toBeNull();
  });

  test('tests never see the REDIS_URL from server/.env', () => {
    expect(process.env.REDIS_URL).toBe('');
  });

  test.each([
    ['not a url', 'REDIS_URL is not a valid URL'],
    [`http://${USER}:${SECRET}@${HOST}`, 'must start with redis:// or rediss://'],
    [`mongodb://${USER}:${SECRET}@${HOST}/x`, 'must start with redis:// or rediss://'],
    ['redis://', 'and name a host'],
  ])('refuses %p without repeating it', (value, message) => {
    let thrown;
    try { readRedisUrl(value); } catch (error) { thrown = error; }
    expect(thrown?.message).toContain(message);
    expectNoCredentials(thrown.message);
  });

  test.each(['redis://localhost:6379', 'rediss://default:pw@example.com:6380', URL_WITH_CREDENTIALS])('accepts %s', (value) => {
    expect(readRedisUrl(value)).toBe(value);
  });
});

describe('without REDIS_URL', () => {
  test('creates no client, reports not-configured, and says it runs as one instance', async () => {
    const { made, createClient } = factory();
    await expect(connectRedis({ url: '', createClient })).resolves.toBeNull();
    expect(made).toHaveLength(0);
    expect(redisClient()).toBeNull();
    expect(redisStatus()).toBe('not-configured');
    expect(isRedisReady()).toBe(false);
    expect(logs.records.find((r) => r.event === 'redis.off')?.msg).toContain('running as one instance');
  });

  test('shutdown is a no-op', async () => {
    await connectRedis({ url: '', createClient: factory().createClient });
    await expect(disconnectRedis()).resolves.toBeUndefined();
  });

  test('an unusable REDIS_URL throws before any client is made', () => {
    const { made, createClient } = factory();
    expect(() => connectRedis({ url: 'ftp://example.com', createClient })).toThrow('REDIS_URL must start with');
    expect(made).toHaveLength(0);
  });
});

describe('connecting', () => {
  test('connects once with a bounded timeout and a capped, growing retry delay', async () => {
    const { made, createClient } = factory();
    const pending = connectRedis({ url: 'redis://localhost:6379', createClient });
    expect(redisStatus()).toBe('connecting');
    expect(isRedisReady()).toBe(false); // a client object alone is not a connection
    const [client] = made;
    expect(client.options.url).toBe('redis://localhost:6379');
    expect(client.options.socket.connectTimeout).toBe(5_000);
    client.succeed();
    await expect(pending).resolves.toBe(client);
    expect(redisStatus()).toBe('connected');
    expect(isRedisReady()).toBe(true);
    expect(redisClient()).toBe(client);
    expect(gaugeValue('redis.connected')).toBe(1);
    expect(logs.records.map((r) => r.event)).toContain('redis.connected');
  });

  test('the reconnect delay grows from 250 ms and never exceeds 10.25 s', () => {
    const none = () => 0;
    expect([0, 1, 2, 3, 4, 5, 6].map((n) => reconnectDelay(n, none))).toEqual([250, 500, 1000, 2000, 4000, 8000, 10000]);
    expect(reconnectDelay(1000, none)).toBe(10_000);
    expect(reconnectDelay(1000, () => 0.999)).toBeLessThanOrEqual(10_250);
    expect(reconnectDelay(0, () => 0.999)).toBeGreaterThanOrEqual(250);
  });

  test('never makes a second client or a second connection attempt', async () => {
    const { made, createClient } = factory();
    const first = connectRedis({ url: 'redis://localhost:6379', createClient });
    const second = connectRedis({ url: 'redis://localhost:6379', createClient });
    expect(second).toBe(first);
    made[0].succeed();
    await first;
    await expect(connectRedis({ url: 'redis://localhost:6379', createClient })).resolves.toBe(made[0]);
    expect(made).toHaveLength(1);
    expect(made[0].calls.filter((c) => c === 'connect')).toHaveLength(1);
  });

  test('an initial failure does not reject or crash: startup goes on and the client keeps retrying', async () => {
    const { made, createClient } = factory();
    const pending = connectRedis({ url: URL_WITH_CREDENTIALS, createClient, startupWaitMs: 50 });
    const [client] = made;
    client.fail(connectionError('ECONNREFUSED'));
    client.fail(connectionError('ECONNREFUSED'));
    client.fail(connectionError('ECONNREFUSED'));
    await expect(pending).resolves.toBeNull();
    expect(redisStatus()).toBe('reconnecting');
    expect(isRedisReady()).toBe(false);
    expect(counterValue('redis.errors')).toBe(3);
    // One warning for the outage, not one per attempt, plus the startup notice.
    expect(logs.records.filter((r) => r.event === 'redis.error')).toHaveLength(1);
    expect(logs.records.find((r) => r.event === 'redis.unavailable')?.msg).toContain('starting without it');
    expect(client.lastDelay).toBeGreaterThanOrEqual(1000);

    // Redis comes up later: the same client connects.
    client.succeed();
    expect(redisStatus()).toBe('connected');
    expect(isRedisReady()).toBe(true);
    expect(made).toHaveLength(1);
  });

  test('a client that gives up leaves the server running, reported as disconnected', async () => {
    const { made, createClient } = factory();
    const pending = connectRedis({ url: 'redis://localhost:6379', createClient });
    made[0].giveUp(connectionError('WRONGPASS', 'WRONGPASS invalid username-password pair'));
    await expect(pending).resolves.toBeNull();
    expect(redisStatus()).toBe('disconnected');
    expect(logs.records.find((r) => r.event === 'redis.unavailable')?.msg).toContain('WRONGPASS');
  });
});

describe('after connecting', () => {
  async function connected(url = 'redis://localhost:6379') {
    const { made, createClient } = factory();
    const pending = connectRedis({ url, createClient });
    made[0].succeed();
    await pending;
    return made[0];
  }

  test('an unexpected disconnection is reported, retried, and recovered from', async () => {
    const client = await connected();
    client.fail(connectionError('ECONNRESET'));
    expect(redisStatus()).toBe('reconnecting');
    expect(isRedisReady()).toBe(false);
    expect(gaugeValue('redis.connected')).toBe(0);
    expect(counterValue('redis.reconnects')).toBe(1);
    client.fail(connectionError('ECONNREFUSED'));
    expect(redisStatus()).toBe('reconnecting');

    client.succeed();
    await settle();
    expect(redisStatus()).toBe('connected');
    expect(gaugeValue('redis.connected')).toBe(1);
    expect(logs.records.map((r) => r.event)).toEqual(expect.arrayContaining(['redis.connected', 'redis.error', 'redis.reconnected']));
    // A second outage is logged again.
    client.fail(connectionError('ECONNRESET'));
    expect(logs.records.filter((r) => r.event === 'redis.error')).toHaveLength(2);
  });

  test('shutdown closes the connection cleanly, once, and can be called again', async () => {
    const client = await connected();
    await Promise.all([disconnectRedis(), disconnectRedis()]);
    expect(client.calls).toEqual(['connect', 'close']);
    expect(redisClient()).toBeNull();
    expect(redisStatus()).toBe('disconnected');
    expect(isRedisReady()).toBe(false);
    await expect(disconnectRedis()).resolves.toBeUndefined();
    expect(client.calls).toEqual(['connect', 'close']);
    // A late error from the closed socket must not become an uncaught exception.
    expect(() => client.emit('error', new Error('late'))).not.toThrow();
  });

  test('a close that hangs is cut off after the timeout', async () => {
    const client = await connected();
    client.hangOnClose = true;
    await disconnectRedis({ timeoutMs: 30 });
    expect(client.calls).toEqual(['connect', 'close', 'destroy']);
    expect(redisStatus()).toBe('disconnected');
    expect(logs.records.map((r) => r.event)).toContain('redis.close_timeout');
  });

  test('a new connection can be made after shutdown', async () => {
    await connected();
    await disconnectRedis();
    const again = await connected();
    expect(redisClient()).toBe(again);
    expect(redisStatus()).toBe('connected');
  });
});

describe('shutdown when the connection never succeeded', () => {
  test('while the first attempt is still retrying: stops it at once, without close()', async () => {
    const { made, createClient } = factory();
    const pending = connectRedis({ url: 'redis://localhost:6379', createClient });
    made[0].fail(connectionError('ECONNREFUSED'));
    await disconnectRedis();
    expect(made[0].calls).toEqual(['connect', 'destroy']);
    await expect(pending).resolves.toBeNull();
    expect(redisStatus()).toBe('disconnected');
    expect(redisClient()).toBeNull();
  });

  test('after the client gave up: nothing left to close', async () => {
    const { made, createClient } = factory();
    const pending = connectRedis({ url: 'redis://localhost:6379', createClient });
    made[0].giveUp(connectionError('ECONNREFUSED'));
    await pending;
    await expect(disconnectRedis()).resolves.toBeUndefined();
    expect(made[0].calls).toEqual(['connect']);
  });

  test('a failing close is logged, not thrown', async () => {
    const { made, createClient } = factory();
    const pending = connectRedis({ url: 'redis://localhost:6379', createClient });
    made[0].succeed();
    await pending;
    made[0].close = async () => { throw Object.assign(new Error(`closing ${URL_WITH_CREDENTIALS}`), { code: 'EPIPE' }); };
    await expect(disconnectRedis()).resolves.toBeUndefined();
    expect(logs.records.find((r) => r.event === 'redis.close_failed')?.msg).toContain('EPIPE');
    expect(made[0].calls).toContain('destroy'); // still cut off
    expect(redisClient()).toBeNull();
    expectNoCredentials(logs.text());
  });
});

describe('status changes', () => {
  test('listeners hear each change once, in order, until removed; a failing listener is logged, not thrown', async () => {
    const heard = [];
    const listener = (status, previous) => heard.push(`${previous}->${status}`);
    const stop = onRedisStatus(listener);
    const again = onRedisStatus(listener); // the same function twice: registered once
    const broken = onRedisStatus(() => { throw new Error('listener bug'); });
    try {
      const { made, createClient } = factory();
      const pending = connectRedis({ url: 'redis://localhost:6379', createClient });
      made[0].succeed();
      await pending;
      made[0].fail(connectionError('ECONNRESET'));
      made[0].fail(connectionError('ECONNREFUSED')); // no change: not heard again
      made[0].succeed();
      await settle();
      await disconnectRedis();
      expect(heard.slice(1)).toEqual(['connecting->connected', 'connected->reconnecting', 'reconnecting->connected', 'connected->disconnected']);
      expect(heard[0]).toMatch(/->connecting$/);
      expect(logs.records.filter((r) => r.event === 'redis.listener_failed').length).toBeGreaterThan(0);
    } finally {
      stop();
      again();
      broken();
    }
    const before = heard.length;
    await connectRedis({ url: '', createClient: factory().createClient });
    expect(heard).toHaveLength(before);
  });
});

describe('health', () => {
  test('readiness and metrics report the actual status, which never decides readiness', async () => {
    process.env.METRICS_TOKEN = 'metrics-token-for-tests-0123456789';
    const auth = { Authorization: `Bearer ${process.env.METRICS_TOKEN}` };
    try {
      useDatabaseState(() => true);
      await connectRedis({ url: '' }); // after earlier tests closed theirs: Redis off
      expect((await request(app).get('/api/health/ready').expect(200)).body.data.redis).toBe('not-configured');

      const { made, createClient } = factory();
      const pending = connectRedis({ url: URL_WITH_CREDENTIALS, createClient, startupWaitMs: 20 });
      // A client exists but has not connected: not reported as connected.
      expect((await request(app).get('/api/health/ready').expect(200)).body.data.redis).toBe('connecting');
      made[0].fail(connectionError('ECONNREFUSED'));
      await pending;
      // Redis down, database up: still ready.
      const down = await request(app).get('/api/health/ready').expect(200);
      expect(down.body.data).toMatchObject({ status: 'ready', database: 'connected', redis: 'reconnecting' });

      made[0].succeed();
      const up = await request(app).get('/api/health/ready').expect(200);
      expect(up.body.data.redis).toBe('connected');
      const metrics = await request(app).get('/api/health/metrics').set(auth).expect(200);
      expect(metrics.body.data).toMatchObject({ redis: 'connected', gauges: { 'redis.connected': 1 }, counters: { 'redis.errors': 1 } });

      // Without the database, readiness fails for the database alone.
      useDatabaseState(() => false);
      const notReady = await request(app).get('/api/health/ready').expect(503);
      expect(notReady.body.data).toMatchObject({ database: 'disconnected', redis: 'connected' });

      for (const body of [down.text, up.text, metrics.text, notReady.text]) expectNoCredentials(body);
      expect(Object.keys(up.body.data).sort()).toEqual(['database', 'redis', 'status', 'timestamp']);
    } finally {
      delete process.env.METRICS_TOKEN;
    }
  });

  test('liveness does not depend on Redis', async () => {
    const { made, createClient } = factory();
    const pending = connectRedis({ url: 'redis://localhost:6379', createClient, startupWaitMs: 20 });
    made[0].giveUp(connectionError('ECONNREFUSED'));
    await pending;
    expect((await request(app).get('/api/health')).status).toBe(200);
  });
});

describe('credentials', () => {
  test('never appear in any log record, whatever the errors say', async () => {
    const { made, createClient } = factory();
    const pending = connectRedis({ url: URL_WITH_CREDENTIALS, createClient, startupWaitMs: 20 });
    const client = made[0];
    client.fail(connectionError('ECONNREFUSED'));
    client.fail(Object.assign(new Error(`WRONGPASS for ${USER}:${SECRET}`), { code: 'WRONGPASS' }));
    await pending;
    client.succeed();
    client.fail(new Error(`Socket closed unexpectedly: ${URL_WITH_CREDENTIALS}`));
    client.succeed();
    await disconnectRedis();
    expect(logs.records.length).toBeGreaterThan(3);
    expectNoCredentials(logs.text());
  });
});

describe('with the real redis package (no server)', () => {
  test('an unreachable Redis is retried in the background without crashing, and shutdown stops it', async () => {
    const pending = connectRedis({ url: `redis://${USER}:${SECRET}@127.0.0.1:1`, startupWaitMs: 300 });
    await expect(pending).resolves.toBeNull();
    expect(['connecting', 'reconnecting']).toContain(redisStatus());
    expect(isRedisReady()).toBe(false);
    expect(redisClient()?.isOpen).toBe(true);
    await disconnectRedis();
    await tick();
    expect(redisClient()).toBeNull();
    expect(redisStatus()).toBe('disconnected');
    expectNoCredentials(logs.text());
  }, 15_000);
});

// What the Monitoring page shows (GET /api/workspace/monitoring, service.redis): whether Redis is
// configured, its status, and the latest connection error's code only.
describe('redisState', () => {
  const state = (status, error = null) => ({ configured: status !== 'not-configured', status, error });

  test('1. not configured: no REDIS_URL', async () => {
    await connectRedis({ url: '' });
    expect(redisState()).toEqual(state('not-configured'));
  });

  test('2–3. connecting, with the latest error while it tries, then connected with the error cleared', async () => {
    const { made, createClient } = factory();
    const startup = connectRedis({ url: URL_WITH_CREDENTIALS, createClient, startupWaitMs: 60_000 });
    expect(redisState()).toEqual(state('connecting'));
    made[0].fail(connectionError('ECONNREFUSED'));
    expect(redisState()).toEqual(state('connecting', 'ECONNREFUSED'));
    made[0].succeed();
    await startup;
    expect(redisState()).toEqual(state('connected'));
  });

  test('4 and 6. a DNS failure at startup: configured, reconnecting with ENOTFOUND (never connected), and the log says so', async () => {
    const { made, createClient } = factory();
    const startup = connectRedis({ url: URL_WITH_CREDENTIALS, createClient, startupWaitMs: 20 });
    made[0].fail(connectionError('ENOTFOUND', `getaddrinfo ENOTFOUND ${HOST}`));
    expect(await startup).toBeNull();
    expect(redisState()).toEqual(state('reconnecting', 'ENOTFOUND'));
    expect(isRedisReady()).toBe(false);
    const text = logs.text();
    expect(text).toContain('Redis connection error (ENOTFOUND)');
    expect(text).toContain('Redis did not connect within 20 ms (last error: ENOTFOUND); starting without it');
    expectNoCredentials(text + JSON.stringify(redisState()));
  });

  test('4. a lost connection: reconnecting, with what went wrong', async () => {
    const { made, createClient } = factory();
    const startup = connectRedis({ url: URL_WITH_CREDENTIALS, createClient });
    made[0].succeed();
    await startup;
    made[0].fail(connectionError('ETIMEDOUT'));
    expect(redisState()).toEqual(state('reconnecting', 'ETIMEDOUT'));
    made[0].succeed();
    expect(redisState()).toEqual(state('connected'));
  });

  test('5. disconnected: the client gave up', async () => {
    const { made, createClient } = factory();
    const startup = connectRedis({ url: URL_WITH_CREDENTIALS, createClient, startupWaitMs: 60_000 });
    made[0].giveUp(connectionError('ECONNREFUSED'));
    expect(await startup).toBeNull();
    expect(redisState()).toEqual(state('disconnected', 'ECONNREFUSED'));
  });

  test('only a code or an error class name is kept, never a message', async () => {
    const { made, createClient } = factory();
    connectRedis({ url: URL_WITH_CREDENTIALS, createClient, startupWaitMs: 60_000 });
    made[0].fail(Object.assign(new Error(`refused by ${HOST} for ${SECRET}`), { code: `bad code ${SECRET}` }));
    expect(redisState().error).toBeNull();
    made[0].fail(Object.assign(new Error(`timed out connecting to ${HOST}`), { name: 'ConnectionTimeoutError' }));
    expect(redisState().error).toBe('ConnectionTimeoutError');
    expectNoCredentials(JSON.stringify(redisState()));
  });
});

// The first log line of an outage says what happened, safely (src/config/redis.js, lostOrFailed).
// node-redis's own error classes leave `name` as "Error", and a socket closed by the server has no
// code, which used to log as "Redis connection error (Error)". These use the client's real classes.
describe('connection-loss logging', () => {
  const lines = () => logs.records.filter((r) => r.event === 'redis.error');
  const connectedClient = async () => {
    const { made, createClient } = factory();
    const startup = connectRedis({ url: URL_WITH_CREDENTIALS, createClient });
    made[0].succeed();
    await startup;
    return made[0];
  };

  test('a socket closed by the server (no code, a generic name): "connection lost (socket closed)"', async () => {
    const { SocketClosedUnexpectedlyError } = await import('redis');
    const error = new SocketClosedUnexpectedlyError();
    expect([error.name, error.code]).toEqual(['Error', undefined]); // what the client really sends
    const redis = await connectedClient();
    redis.fail(error);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatchObject({ level: 'warn', msg: 'Redis connection lost (socket closed); retrying in the background', error: { name: 'SocketClosedUnexpectedlyError' } });
    expect(logs.text()).not.toContain('(Error)');
    expect(redisStatus()).toBe('reconnecting'); // behaviour as before
  });

  test.each([
    ['ECONNREFUSED'], ['ENOTFOUND'], ['ETIMEDOUT'], ['ECONNRESET'],
  ])('a system code is kept: %s', async (code) => {
    const redis = await connectedClient();
    redis.fail(connectionError(code));
    expect(lines()[0]).toMatchObject({ msg: `Redis connection error (${code}); retrying in the background`, error: { code } });
  });

  test('client classes without a code are named in words, or by their class', async () => {
    const { ConnectionTimeoutError, SocketTimeoutError, ClientClosedError } = await import('redis');
    const cases = [
      [new ConnectionTimeoutError(), 'connection attempt timed out'],
      [new SocketTimeoutError(5000), 'no answer in time'],
      [new ClientClosedError(), 'ClientClosedError'],
      [Object.assign(new Error(`weird failure at ${HOST}`), { code: 42 }), 'unknown cause'], // nothing safe to say
    ];
    for (const [error, said] of cases) {
      logs.stop();
      logs = captureLogs({ level: 'debug' });
      await disconnectRedis();
      const redis = await connectedClient();
      redis.fail(error);
      expect(lines()[0].msg).toBe(`Redis connection error (${said}); retrying in the background`);
    }
  });

  test('one line per outage, however many errors; the next outage after reconnecting logs again', async () => {
    const { SocketClosedUnexpectedlyError } = await import('redis');
    const redis = await connectedClient();
    redis.fail(new SocketClosedUnexpectedlyError());
    redis.fail(connectionError('ECONNREFUSED'));
    redis.fail(connectionError('ECONNREFUSED'));
    expect(lines()).toHaveLength(1);
    expect(lines()[0].msg).toBe('Redis connection lost (socket closed); retrying in the background');
    expect(counterValue('redis.errors')).toBe(3); // every error still counted
    redis.succeed();
    expect(redisStatus()).toBe('connected');
    expect(logs.records.map((r) => r.event)).toContain('redis.reconnected');
    redis.fail(new SocketClosedUnexpectedlyError());
    expect(lines()).toHaveLength(2);
  });

  test('never the URL, host, user, password or the raw message', async () => {
    const { SocketClosedUnexpectedlyError } = await import('redis');
    const redis = await connectedClient();
    redis.fail(Object.assign(new SocketClosedUnexpectedlyError(), { message: `closed by ${HOST} for ${USER}:${SECRET}` }));
    redis.succeed();
    redis.fail(connectionError('ECONNREFUSED')); // its message quotes the URL with credentials
    const text = logs.text();
    expectNoCredentials(text);
    for (const raw of ['Socket closed unexpectedly', 'closed by', 'connect ECONNREFUSED 10.0.0.5']) expect(text).not.toContain(raw);
  });
});

// A REDIS_URL without a password sends no AUTH, and node-redis then reports "ready" even when the
// server requires a password (found against a real Valkey 8.1.13: every command then fails with
// NOAUTH). Such a connection counts only once a PING is answered. With a password, the handshake's
// AUTH decides, as before.
describe('authentication: Redis counts as connected only when it answers', () => {
  const NO_PASSWORD = `redis://${HOST}:6379`;
  const readiness = async () => (await request(app).get('/api/health/ready').expect(200)).body.data.redis;
  beforeEach(() => { useDatabaseState(() => true); });

  test('with the right password: connected at once, without an extra PING; readiness says connected', async () => {
    const { made, createClient } = factory();
    const pending = connectRedis({ url: URL_WITH_CREDENTIALS, createClient });
    made[0].succeed();
    await expect(pending).resolves.toBe(made[0]);
    expect(redisStatus()).toBe('connected');
    expect(isRedisReady()).toBe(true);
    expect(made[0].pings ?? 0).toBe(0);
    expect(await readiness()).toBe('connected');
  });

  test('without a password, on a server that requires one: unavailable (NOAUTH), never connected; readiness says so', async () => {
    const { made, createClient } = factory();
    const pending = connectRedis({ url: NO_PASSWORD, createClient, startupWaitMs: 200, random: () => 0 });
    made[0].requirePassword = true;
    made[0].succeed(); // node-redis: "ready" all the same
    await expect(pending).resolves.toBeNull();
    expect(redisStatus()).toBe('reconnecting');
    expect(isRedisReady()).toBe(false);
    expect(redisState()).toEqual({ configured: true, status: 'reconnecting', error: 'NOAUTH' });
    expect(gaugeValue('redis.connected')).toBe(0);
    expect(await readiness()).toBe('reconnecting');
    // Neither the connected notice nor a second warning; the startup notice names the code.
    const events = logs.records.map((r) => r.event);
    expect(events).not.toContain('redis.connected');
    expect(logs.records.filter((r) => r.event === 'redis.error')).toHaveLength(1);
    expect(logs.records.find((r) => r.event === 'redis.error')).toMatchObject({ error: { code: 'NOAUTH' } });
    expect(logs.records.find((r) => r.event === 'redis.unavailable')?.msg).toContain('NOAUTH');
    expectNoCredentials(logs.text());
  });

  test('no rapid loop: the PING is repeated on the same connection with the reconnect delays', async () => {
    const { made, createClient } = factory();
    const pending = connectRedis({ url: NO_PASSWORD, createClient, startupWaitMs: 50, random: () => 0 });
    made[0].requirePassword = true;
    made[0].succeed();
    await pending;
    await new Promise((resolve) => { setTimeout(resolve, 900); }); // checks at 0, 250 and 750 ms
    expect(made[0].pings).toBeGreaterThanOrEqual(2);
    expect(made[0].pings).toBeLessThanOrEqual(4);
    expect(made[0].calls).toEqual(['connect']); // no reconnects, no new connections
    expect(made).toHaveLength(1);
    expect(logs.records.filter((r) => r.event === 'redis.error')).toHaveLength(1);
  });

  test('recovers by itself once the server answers (it stopped requiring a password)', async () => {
    const { made, createClient } = factory();
    const pending = connectRedis({ url: NO_PASSWORD, createClient, startupWaitMs: 50, random: () => 0 });
    made[0].requirePassword = true;
    made[0].succeed();
    await pending;
    expect(isRedisReady()).toBe(false);
    made[0].requirePassword = false;
    const start = Date.now();
    while (!isRedisReady() && Date.now() - start < 3000) await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(redisStatus()).toBe('connected');
    expect(redisState().error).toBeNull();
    expect(await readiness()).toBe('connected');
    expect(logs.records.map((r) => r.event)).toContain('redis.connected');
    expect(made[0].calls).toEqual(['connect']);
  });

  test('the right URL after a restart: connected and ready again', async () => {
    const first = factory();
    const pending = connectRedis({ url: NO_PASSWORD, createClient: first.createClient, startupWaitMs: 50 });
    first.made[0].requirePassword = true;
    first.made[0].succeed();
    await pending;
    expect(await readiness()).toBe('reconnecting');
    await disconnectRedis(); // the service restarts with REDIS_URL corrected
    const second = factory();
    const again = connectRedis({ url: URL_WITH_CREDENTIALS, createClient: second.createClient });
    second.made[0].succeed();
    await expect(again).resolves.toBe(second.made[0]);
    expect(await readiness()).toBe('connected');
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    expect(first.made[0].pings).toBe(1); // the old connection's check stopped with it
  });

  test('a wrong password fails the connection itself: not connected, no PING', async () => {
    const { made, createClient } = factory();
    const pending = connectRedis({ url: URL_WITH_CREDENTIALS, createClient, startupWaitMs: 50 });
    made[0].fail(connectionError('WRONGPASS', 'WRONGPASS invalid username-password pair or user is disabled.'));
    await expect(pending).resolves.toBeNull();
    expect(redisStatus()).toBe('reconnecting');
    expect(isRedisReady()).toBe(false);
    expect(redisState().error).toBe('WRONGPASS');
    expect(await readiness()).toBe('reconnecting');
    expect(made[0].pings ?? 0).toBe(0);
    expectNoCredentials(logs.text());
  });

  test('without a password, Redis down at startup then up: retried as before, then checked and connected', async () => {
    const { made, createClient } = factory();
    const pending = connectRedis({ url: NO_PASSWORD, createClient, startupWaitMs: 50 });
    made[0].fail(connectionError('ECONNREFUSED'));
    made[0].fail(connectionError('ECONNREFUSED'));
    await expect(pending).resolves.toBeNull();
    expect(redisStatus()).toBe('reconnecting');
    expect(made[0].lastDelay).toBeGreaterThanOrEqual(500); // the usual growing delay
    made[0].succeed();
    await settle();
    expect(redisStatus()).toBe('connected');
    expect(made[0].pings).toBe(1);
    expect(await readiness()).toBe('connected');
  });

  test('a command refused for memory (OOM) is not an authentication failure: no check, no reconnect', async () => {
    const { made, createClient } = factory();
    const pending = connectRedis({ url: NO_PASSWORD, createClient });
    made[0].succeed();
    await pending;
    expect(made[0].pings).toBe(1);
    made[0].commandError = new Error("OOM command not allowed when used memory > 'maxmemory'.");
    for (let i = 0; i < 5; i += 1) await expect(sendRedisCommand(['SET', 'k', 'v'])).rejects.toThrow(/^OOM/);
    expect(redisStatus()).toBe('connected');
    expect(isRedisReady()).toBe(true);
    expect(made[0].pings).toBe(1); // no new check
    expect(made[0].calls).toEqual(['connect']); // no restart, no reconnect
    expect(counterValue('redis.stall_restarts')).toBe(0);
    expect(await readiness()).toBe('connected');
  });

  test('a PING refused for another reason is reported by its code, never by its text', async () => {
    const { made, createClient } = factory();
    const pending = connectRedis({ url: NO_PASSWORD, createClient, startupWaitMs: 50 });
    made[0].pingError = new Error(`NOPERM this user has no permissions (${URL_WITH_CREDENTIALS})`);
    made[0].succeed();
    await pending;
    expect(redisState()).toEqual({ configured: true, status: 'reconnecting', error: 'NOPERM' });
    expectNoCredentials(logs.text());
    expect(logs.text()).not.toContain('no permissions');
  });
});
