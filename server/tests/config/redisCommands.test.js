import { createHash } from 'node:crypto';
import net from 'node:net';
import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { useDatabaseState } from '../../src/controllers/healthController.js';
import {
  REDIS_COMMAND_QUEUE_MAX, connectRedis, disconnectRedis, isRedisReady, onRedisStatus, redisClient, redisStatus, sendRedisCommand,
} from '../../src/config/redis.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { guardClient } from '../../src/realtime/redisAdapter.js';
import { notificationEmailCooldown } from '../../src/services/notificationEmail.js';
import { captureLogs } from '../../src/utils/logger.js';
import { counterValue, resetMetrics } from '../../src/utils/metrics.js';

// Commands on the shared client when Redis stops answering (src/config/redis.js, sendRedisCommand),
// with the real node-redis 5.10.0 client against a small server in this process that speaks the
// Redis protocol. It can stop answering on the connections it has (as a connection that silently
// died: commands are read, nothing comes back, the socket stays open) while still accepting new
// ones, or answer slowly but in order. No Redis server is used.

const ORIGIN = 'http://localhost:5173';
jest.setTimeout(30_000);

class FakeRedisServer {
  constructor() {
    this.sockets = new Set();
    this.connections = 0;
    this.closed = 0;
    this.received = 0;
    this.delayMs = 0; // for EVAL only: a slow script
    this.server = net.createServer((socket) => this.accept(socket));
  }

  listen() { return new Promise((resolve) => { this.server.listen(0, '127.0.0.1', () => resolve(this.server.address().port)); }); }

  async stop() {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => { this.server.close(resolve); });
  }

  // Every connection open now stops answering; new connections answer.
  stallExisting() { for (const socket of this.sockets) socket.stalled = true; }

  // As Redis and Valkey answer with `requirepass` set (`password`), and with memory full (`oom`):
  // before AUTH every command but AUTH gets NOAUTH; a wrong password gets WRONGPASS. Null: the
  // command is answered normally.
  gate(socket, [command, ...rest]) {
    const name = command.toUpperCase();
    if (this.password && name === 'AUTH') {
      if (rest.at(-1) !== this.password) return '-WRONGPASS invalid username-password pair or user is disabled.\r\n';
      socket.authenticated = true;
      return '+OK\r\n';
    }
    if (this.password && !socket.authenticated) return '-NOAUTH Authentication required.\r\n';
    if (this.oom && name === 'SET') return "-OOM command not allowed when used memory > 'maxmemory'.\r\n";
    return null;
  }

  accept(socket) {
    this.connections += 1;
    this.sockets.add(socket);
    let buffer = Buffer.alloc(0);
    let replies = Promise.resolve(); // in order, as Redis answers
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const parsed = parse(buffer);
        if (!parsed) break;
        buffer = buffer.subarray(parsed.length);
        this.received += 1;
        if (socket.stalled) continue;
        const delay = parsed.args[0].toUpperCase() === 'EVAL' ? this.delayMs : 0;
        const reply = this.gate(socket, parsed.args) ?? answer(parsed.args);
        replies = replies.then(() => new Promise((resolve) => { setTimeout(resolve, delay); })).then(() => { if (!socket.destroyed && !socket.stalled) socket.write(reply); });
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => { this.closed += 1; this.sockets.delete(socket); });
  }
}

function parse(buffer) {
  const text = buffer.toString('latin1');
  if (!text.startsWith('*')) return null;
  let end = text.indexOf('\r\n');
  if (end < 0) return null;
  const count = Number(text.slice(1, end));
  let pos = end + 2;
  const args = [];
  for (let i = 0; i < count; i += 1) {
    end = text.indexOf('\r\n', pos);
    if (end < 0) return null;
    const length = Number(text.slice(pos + 1, end));
    const start = end + 2;
    if (text.length < start + length + 2) return null;
    args.push(text.slice(start, start + length));
    pos = start + length + 2;
  }
  return { args, length: pos };
}

const bulk = (s) => `$${Buffer.byteLength(s)}\r\n${s}\r\n`;
function answer([command, ...rest]) {
  switch (command.toUpperCase()) {
    case 'PING': return '+PONG\r\n';
    case 'SCRIPT': return bulk(createHash('sha1').update(rest[1]).digest('hex'));
    case 'EVALSHA': return '*2\r\n:1\r\n:60000\r\n'; // rate-limit-redis: one hit, a minute left
    case 'EVAL':
      if (rest[0].includes("'HINCRBY', KEYS[1], 'n', ARGV[1]")) return `*4\r\n:1\r\n:1\r\n:60000\r\n${bulk('w1')}`; // a quota take, allowed
      if (rest[0] === 'slow') return '+OK\r\n';
      return ':0\r\n';
    default: return '+OK\r\n'; // CLIENT SETINFO and the like
  }
}

let fake;
let logs;
let unhandled;
beforeEach(async () => {
  resetMetrics();
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  notificationEmailCooldown.reset();
  logs = captureLogs({ level: 'debug' });
  unhandled = jest.fn();
  process.on('unhandledRejection', unhandled);
  fake = new FakeRedisServer();
  const port = await fake.listen();
  await connectRedis({ url: `redis://127.0.0.1:${port}`, startupWaitMs: 3000 });
  expect(redisStatus()).toBe('connected');
});
afterEach(async () => {
  await disconnectRedis();
  await connectRedis({ url: '' });
  await fake.stop();
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  process.off('unhandledRejection', unhandled);
  expect(unhandled).not.toHaveBeenCalled();
  logs.stop();
});

const until = async (check, ms = 5000) => {
  const start = Date.now();
  while (!check() && Date.now() - start < ms) await new Promise((resolve) => { setTimeout(resolve, 20); });
  return check();
};
const timed = async (work) => {
  const start = Date.now();
  const result = await work().then((value) => ({ value }), (error) => ({ error }));
  return { ...result, ms: Date.now() - start };
};

describe('a connection that stops answering', () => {
  test('a command is given up within a second; the connection is dropped and a new one carries on', async () => {
    const client = redisClient();
    expect(client.options.commandsQueueMaxLength).toBe(REDIS_COMMAND_QUEUE_MAX);
    fake.stallExisting();
    const result = await timed(() => sendRedisCommand(['PING']));
    expect(result.error?.name).toBe('RedisCommandTimeoutError');
    expect(result.ms).toBeLessThan(1500);
    // The check's PING gets no answer either: the old connection is closed, a new one opened.
    expect(await until(() => counterValue('redis.stall_restarts') === 1 && isRedisReady())).toBe(true);
    expect(fake.closed).toBe(1);
    expect(fake.connections).toBe(2);
    expect(redisClient()).toBe(client); // the same client object: whoever holds it carries on
    await expect(sendRedisCommand(['PING'])).resolves.toBe('PONG');
    expect(counterValue('redis.command_timeouts')).toBeGreaterThanOrEqual(1);
    expect(logs.records.find((r) => r.event === 'redis.stalled')?.msg).toBe('Redis stopped answering; dropping the connection and reconnecting.');
  });

  test('repeated timeouts never pile up: each stall drops what was queued, and every wave stays bounded', async () => {
    for (let wave = 1; wave <= 3; wave += 1) {
      fake.stallExisting();
      const results = await Promise.all(Array.from({ length: 50 }, () => timed(() => sendRedisCommand(['PING']))));
      for (const r of results) {
        expect(r.error).toBeDefined(); // never answered: none can succeed
        expect(r.ms).toBeLessThan(1500);
      }
      // One restart per stall (one check at a time), and the stalled connection is closed by the client.
      expect(await until(() => counterValue('redis.stall_restarts') === wave && isRedisReady())).toBe(true);
      expect(fake.closed).toBe(wave);
    }
    await expect(sendRedisCommand(['PING'])).resolves.toBe('PONG');
    expect(fake.sockets.size).toBe(1); // only the live connection: nothing left holding old commands
  });

  test('a Redis that is merely slow is not restarted', async () => {
    fake.delayMs = 1300;
    const slow = await timed(() => sendRedisCommand(['EVAL', 'slow', '0']));
    expect(slow.error?.name).toBe('RedisCommandTimeoutError');
    expect(slow.ms).toBeLessThan(1500);
    // The check's PING, answered after the slow script, within its second: nothing is dropped.
    await new Promise((resolve) => { setTimeout(resolve, 1500); });
    expect(counterValue('redis.stall_restarts')).toBe(0);
    expect(fake.connections).toBe(1);
    await expect(sendRedisCommand(['PING'])).resolves.toBe('PONG');
  });

  test('while the connection is being replaced, commands fail at once instead of queueing', async () => {
    const statuses = [];
    const stop = onRedisStatus((s) => statuses.push(s));
    try {
      fake.stallExisting();
      await sendRedisCommand(['PING']).catch(() => {});
      expect(await until(() => statuses.includes('disconnected'))).toBe(true);
      expect(await until(() => isRedisReady())).toBe(true);
      expect(statuses).toEqual(expect.arrayContaining(['disconnected', 'connected']));
    } finally {
      stop();
    }
  });
});

describe('closing the shared client', () => {
  test('a closed client can no longer change the status of the next one', async () => {
    const old = redisClient();
    await disconnectRedis();
    const port = fake.server.address().port;
    await connectRedis({ url: `redis://127.0.0.1:${port}`, startupWaitMs: 3000 });
    expect(redisClient()).not.toBe(old);
    // Events from the closed client (node-redis emits them on an inner object, _self) change
    // nothing, and a late error is still handled rather than thrown.
    expect(() => old._self.emit('error', Object.assign(new Error('late'), { code: 'ECONNRESET' }))).not.toThrow();
    old._self.emit('reconnecting');
    old._self.emit('end');
    expect(redisStatus()).toBe('connected');
    expect(isRedisReady()).toBe(true);
  });

  test('closing a connection that stopped answering empties its queue', async () => {
    const client = redisClient();
    fake.stallExisting();
    const pending = client.sendCommand(['PING']).then(() => 'answered', (error) => error.message);
    const result = await timed(() => disconnectRedis({ timeoutMs: 200 }));
    expect(result.ms).toBeLessThan(1000);
    expect(await pending).toBe('Disconnects client'); // rejected, not left queued
    expect(logs.records.map((r) => r.event)).toContain('redis.close_timeout');
  });
});

describe('what depends on it, during a stall', () => {
  test('an email-sending route answers 503 within a bounded time, and works again after', async () => {
    fake.stallExisting();
    const result = await timed(() => request(app).post('/api/auth/forgot').set('Origin', ORIGIN).send({ email: 'nobody@team3.dev' }));
    expect(result.value.status).toBe(503);
    expect(result.value.body).toEqual({ success: false, message: 'This is temporarily unavailable. Please try again in a minute.' });
    expect(result.ms).toBeLessThan(3000);
    expect(await until(() => isRedisReady())).toBe(true);
    expect(counterValue('rate_limit.refused_unavailable')).toBeGreaterThanOrEqual(1);
  });

  test('a notification-email cap falls back to memory within a bounded time', async () => {
    fake.stallExisting();
    const result = await timed(() => notificationEmailCooldown.take('recipient:card:mention'));
    expect(result.value).toMatchObject({ allowed: true });
    expect(result.value.reservation.store).toBe('memory');
    expect(result.ms).toBeLessThan(1500);
    // Back in memory, the slot is held there: a second email for the same card is skipped.
    expect((await notificationEmailCooldown.take('recipient:card:mention')).allowed).toBe(false);
  });

  test("the Socket.io adapter's guarded client works on the new connection: it is the same object", async () => {
    const guarded = guardClient(redisClient(), { ready: isRedisReady });
    await expect(guarded.publish('channel', 'before')).resolves.toBe('OK');
    fake.stallExisting();
    await expect(guarded.publish('channel', 'stalled')).rejects.toThrow();
    // The adapter's own commands time out on its side; the next command through sendRedisCommand
    // (the rate limits and quotas) notices the stall and replaces the connection.
    await expect(sendRedisCommand(['PING'])).rejects.toMatchObject({ name: 'RedisCommandTimeoutError' });
    expect(await until(() => counterValue('redis.stall_restarts') === 1 && isRedisReady())).toBe(true);
    await expect(guarded.publish('channel', 'after')).resolves.toBe('OK');
  });
});

// The real node-redis 5.10.0 against a server that requires a password, as found with Valkey
// 8.1.13: without a password in the URL the client sends no AUTH and still reports "ready" (the
// NOAUTH answer to its CLIENT SETINFO is ignored). SyncSpace must not count that as connected.
describe('a server that requires a password (real client)', () => {
  const PASSWORD = 'Hidden-Auth-Pa55word-7';
  let server;
  let port;
  const readiness = async () => (await request(app).get('/api/health/ready').expect(200)).body.data;
  beforeEach(async () => {
    await disconnectRedis(); // the suite's own connection, to the server without a password
    server = new FakeRedisServer();
    server.password = PASSWORD;
    port = await server.listen();
    useDatabaseState(() => true);
  });
  afterEach(async () => {
    await disconnectRedis();
    await server.stop();
    useDatabaseState(null);
    expect(logs.text()).not.toContain(PASSWORD);
  });

  test('the right password: connected, commands answered, readiness connected', async () => {
    await expect(connectRedis({ url: `redis://default:${PASSWORD}@127.0.0.1:${port}`, startupWaitMs: 3000 })).resolves.not.toBeNull();
    expect(redisStatus()).toBe('connected');
    await expect(sendRedisCommand(['PING'])).resolves.toBe('PONG');
    expect((await readiness()).redis).toBe('connected');
  });

  test('no password: node-redis says ready, SyncSpace says unavailable (NOAUTH); readiness not connected', async () => {
    const from = logs.records.length; // the suite's own connection logged before this
    await expect(connectRedis({ url: `redis://127.0.0.1:${port}`, startupWaitMs: 1500 })).resolves.toBeNull();
    expect(redisClient().isReady).toBe(true); // the library's own view: the root cause
    expect(redisStatus()).toBe('reconnecting');
    expect(isRedisReady()).toBe(false);
    expect((await readiness()).redis).toBe('reconnecting');
    // Commands are refused at once here (as during an outage), not sent to fail with NOAUTH.
    await expect(sendRedisCommand(['GET', 'k'])).rejects.toThrow('Redis is not connected');
    const mine = logs.records.slice(from);
    expect(mine.find((r) => r.event === 'redis.error')).toMatchObject({ error: { code: 'NOAUTH' } });
    expect(mine.map((r) => r.event)).not.toContain('redis.connected');
    expect(server.connections).toBe(1); // checked on the same connection: no reconnect loop
  });

  test('a wrong password: not connected, readiness not connected', async () => {
    await expect(connectRedis({ url: `redis://default:wrong-${PASSWORD}@127.0.0.1:${port}`, startupWaitMs: 500 })).resolves.toBeNull();
    expect(isRedisReady()).toBe(false);
    expect(redisStatus()).not.toBe('connected');
    expect((await readiness()).redis).not.toBe('connected');
    expect(logs.text()).not.toContain(`wrong-${PASSWORD}`);
  });

  test('recovers on the same connection once the server stops requiring a password', async () => {
    await connectRedis({ url: `redis://127.0.0.1:${port}`, startupWaitMs: 500 });
    expect(isRedisReady()).toBe(false);
    server.password = null;
    expect(await until(() => isRedisReady(), 4000)).toBe(true);
    expect((await readiness()).redis).toBe('connected');
    await expect(sendRedisCommand(['PING'])).resolves.toBe('PONG');
    expect(server.connections).toBe(1);
  });

  test('OOM on a command: an error for that command only; still connected, no check or reconnect', async () => {
    await connectRedis({ url: `redis://default:${PASSWORD}@127.0.0.1:${port}`, startupWaitMs: 3000 });
    server.oom = true;
    for (let i = 0; i < 3; i += 1) await expect(sendRedisCommand(['SET', 'k', 'v'])).rejects.toThrow(/^OOM/);
    await expect(sendRedisCommand(['PING'])).resolves.toBe('PONG');
    expect(redisStatus()).toBe('connected');
    expect(server.connections).toBe(1);
    expect(counterValue('redis.stall_restarts')).toBe(0);
    expect((await readiness()).redis).toBe('connected');
  });
});
