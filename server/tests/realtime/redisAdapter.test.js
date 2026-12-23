import { EventEmitter } from 'node:events';
import http from 'node:http';
import { jest } from '@jest/globals';
import { createAdapter as createStreamsAdapter } from '@socket.io/redis-streams-adapter';
import { io as connectClient } from 'socket.io-client';
import request from 'supertest';
import app from '../../src/app.js';
import { startServer } from '../../src/lifecycle.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { attachRealtime } from '../../src/realtime/io.js';
import { guardClient } from '../../src/realtime/redisAdapter.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { captureLogs } from '../../src/utils/logger.js';
import { useTestDatabase } from '../setup/database.js';
import {
  CLIENT_URL, SECRET, connected, createBoard, join, nextEvent, pause, person, refused, signIn, workspaceOf,
} from './helpers.js';

// Socket.io on the Redis Streams adapter (src/realtime/redisAdapter.js), with the real adapter
// package (@socket.io/redis-streams-adapter 0.3.1) over a stand-in for Redis kept in this process:
// a stream (XADD, blocking XREAD), PUB/SUB and PUBSUB NUMSUB, shared by every client made from it,
// with an outage switch. No Redis server is needed. Two Socket.io servers sharing one stand-in
// are two API instances.

process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

// ---------- the stand-in for Redis ----------

class FakeRedisServer {
  constructor() {
    this.entries = []; // the stream: { id, message }
    this.sequence = 0;
    this.up = true;
    this.clients = new Set();
    this.waiting = new Set(); // XREADs blocked until an entry arrives or Redis is back
  }

  wake() { for (const wake of [...this.waiting]) wake(); }

  setUp(up) {
    this.up = up;
    for (const client of this.clients) client.isReady = up && client.isOpen;
    this.wake();
  }

  subscribers(channel) {
    return [...this.clients].filter((c) => c.isOpen && c.subscriptions.has(channel));
  }
}

// What the adapter uses of a node-redis 5 client (its dist/util.js): duplicate(), connect(),
// on('error'), xAdd, xRead, publish, subscribe, sendCommand(PUBSUB NUMSUB), disconnect(), and
// sSubscribe, whose presence marks a node-redis client.
class FakeRedisClient extends EventEmitter {
  constructor(server) {
    super();
    this.server = server;
    this.isOpen = true;
    this.isReady = server.up;
    this.subscriptions = new Map();
    this.commands = [];
    server.clients.add(this);
  }

  duplicate() { return new FakeRedisClient(this.server); }

  async connect() {
    while (!this.server.up && this.isOpen) await new Promise((resolve) => { this.server.waiting.add(resolve); });
    this.isReady = this.isOpen;
    return this;
  }

  sSubscribe() { throw new Error('not used'); }

  #check(command) {
    this.commands.push(command);
    if (!this.isOpen) return Promise.reject(new Error('The client is closed'));
    if (!this.server.up) return Promise.reject(new Error('Socket closed unexpectedly'));
    return null;
  }

  xAdd(key, id, message) {
    const refused = this.#check('XADD');
    if (refused) return refused;
    const entryId = `${Date.now()}-${this.server.sequence++}`;
    this.server.entries.push({ id: entryId, message: { ...message } });
    this.server.wake();
    return Promise.resolve(entryId);
  }

  // Waits while Redis is down, as a node-redis client queues commands until it reconnects.
  async xRead([{ id }], { COUNT, BLOCK }) {
    const server = this.server;
    let after = id === '$' ? server.entries.at(-1)?.id ?? null : id;
    const deadline = Date.now() + BLOCK;
    for (;;) {
      if (!this.isOpen) return null;
      if (server.up) {
        const start = after === null ? 0 : server.entries.findIndex((e) => e.id === after) + 1;
        const found = server.entries.slice(start, start + COUNT);
        if (found.length) return [{ name: 'stream', messages: found }];
        if (Date.now() >= deadline) return null;
        after = server.entries.at(-1)?.id ?? after;
      }
      await new Promise((resolve) => {
        const timer = setTimeout(done, server.up ? Math.max(1, deadline - Date.now()) : 50);
        timer.unref();
        function done() { clearTimeout(timer); server.waiting.delete(done); resolve(); }
        server.waiting.add(done);
      });
    }
  }

  publish(channel, payload) {
    const refused = this.#check('PUBLISH');
    if (refused) return refused;
    const receivers = this.server.subscribers(channel);
    for (const client of receivers) setImmediate(() => client.isOpen && this.server.up && client.subscriptions.get(channel)?.(payload));
    return Promise.resolve(receivers.length);
  }

  subscribe(channels, listener) {
    for (const channel of channels) this.subscriptions.set(channel, listener);
    return Promise.resolve();
  }

  sendCommand([command, sub, channel]) {
    const refused = this.#check(`${command} ${sub}`);
    if (refused) return refused;
    return Promise.resolve([channel, this.server.subscribers(channel).length]);
  }

  disconnect() {
    this.isOpen = false;
    this.isReady = false;
    this.subscriptions.clear();
    this.server.clients.delete(this);
    this.server.wake();
  }
}

// The shared client and its status, as src/config/redis.js would report them for one instance.
function sharedRedis(server, { connected: isConnected = true } = {}) {
  const main = new FakeRedisClient(server);
  const listeners = new Set();
  let status = isConnected ? 'connected' : 'reconnecting';
  const createAdapter = jest.fn(createStreamsAdapter);
  return {
    main,
    listeners,
    createAdapter,
    options: {
      client: () => main,
      ready: () => status === 'connected' && server.up && main.isOpen,
      onStatus: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
      createAdapter,
    },
    setStatus(next) {
      const previous = status;
      status = next;
      if (next !== previous) for (const listener of [...listeners]) listener(next, previous);
    },
  };
}

// ---------- API instances ----------

const instances = new Set();
async function startInstance(redis) {
  const server = http.createServer(app);
  const realtime = attachRealtime(server, { clientUrl: CLIENT_URL, redis });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const clients = new Set();
  const instance = {
    server,
    realtime,
    connect: (auth) => {
      const client = connectClient(url, { auth, transports: ['websocket'], reconnection: false, forceNew: true });
      clients.add(client);
      return client;
    },
    stop: async () => {
      if (!instances.delete(instance)) return;
      clients.forEach((client) => client.disconnect());
      await realtime.close();
      await new Promise((resolve) => { server.close(resolve); });
    },
  };
  instances.add(instance);
  return instance;
}

let passwordHash;
let logs;
beforeAll(async () => { passwordHash = await hashPassword('correct-horse-battery-9'); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  logs = captureLogs({ level: 'debug' });
});
afterEach(async () => {
  for (const instance of [...instances].reverse()) await instance.stop();
  logs.stop();
});

const adapterOf = (instance) => instance.realtime.io.of('/').adapter;
const room = (boardId) => `board:${boardId}`;
const events = () => logs.records.map((r) => r.event);

async function team(instance) {
  const [owner, member, outsider] = await Promise.all([person('Tirth', 1, passwordHash), person('Aadarsh', 2, passwordHash), person('Manish', 5, passwordHash)]);
  await workspaceOf(owner, 'team-3', [[member, 'member']]);
  await workspaceOf(outsider, 'elsewhere');
  const tokens = { owner: await signIn(owner), member: await signIn(member), outsider: await signIn(outsider) };
  const board = await createBoard(tokens.owner);
  return { owner, member, outsider, tokens, board, instance };
}

// ---------- tests ----------

describe('without Redis', () => {
  test('Socket.io keeps the in-memory adapter on every namespace', async () => {
    // The real shared client (src/config/redis.js): REDIS_URL is empty in tests.
    const a = await startInstance();
    expect(a.realtime.adapter.mode()).toBe('memory');
    expect(adapterOf(a).constructor.name).toBe('Adapter');
    expect(a.realtime.io.of('/notes').adapter.constructor.name).toBe('Adapter');
    expect(events()).toContain('realtime.memory_adapter');
    expect(logs.records.find((r) => r.event === 'realtime.memory_adapter').msg).toBe('Real-time: one instance (no Redis).');
  });

  test('Redis configured but not connected at startup: starts on the in-memory adapter', async () => {
    const redis = sharedRedis(new FakeRedisServer(), { connected: false });
    const a = await startInstance(redis.options);
    expect(a.realtime.adapter.mode()).toBe('memory');
    expect(redis.createAdapter).not.toHaveBeenCalled();
    expect(adapterOf(a).constructor.name).toBe('Adapter');
    expect(logs.records.find((r) => r.event === 'realtime.memory_adapter').msg).toContain('Redis not connected yet');
  });
});

describe('with Redis connected', () => {
  test('the main namespace uses the Streams adapter; live notes keep the in-memory one', async () => {
    const redis = sharedRedis(new FakeRedisServer());
    const a = await startInstance(redis.options);
    expect(a.realtime.adapter.mode()).toBe('redis');
    expect(redis.createAdapter).toHaveBeenCalledTimes(1);
    expect(redis.createAdapter.mock.calls[0][1]).toEqual({ streamName: 'syncspace:socket.io', channelPrefix: 'syncspace:socket.io' });
    expect(adapterOf(a).constructor.name).toBe('RedisStreamsAdapter');
    expect(a.realtime.io.of('/notes').adapter.constructor.name).toBe('Adapter');
    // QR sign-in's waiting browsers (src/realtime/qrLogin.js) share the same adapter factory.
    expect(a.realtime.io.of('/qr-login').adapter.constructor.name).toBe('RedisStreamsAdapter');
    expect(events()).toContain('realtime.redis_adapter');
  });

  test('authentication, board access and events behave exactly as before', async () => {
    const redis = sharedRedis(new FakeRedisServer());
    const a = await startInstance(redis.options);
    const t = await team(a);
    // Authentication: no token, a bad token, refused as before (tests/realtime/auth.test.js).
    const ENDED = 'Your session has ended. Log in again.';
    expect((await refused(a.connect({}))).message).toBe(ENDED);
    expect((await refused(a.connect({ token: 'not-a-token' }))).message).toBe(ENDED);
    const member = await connected(a.connect({ token: t.tokens.member }));
    const outsider = await connected(a.connect({ token: t.tokens.outsider }));
    // Board access: a member joins with the board's version; to someone outside the workspace the
    // board does not exist, as before (tests/realtime/rooms.test.js).
    expect(await join(member, { boardId: t.board.id })).toEqual({ version: 1 });
    expect(await join(outsider, { boardId: t.board.id })).toEqual({ error: { status: 404, message: 'This board does not exist or was removed.' } });
    // A real change over HTTP reaches the member as before: same event name and payload
    // (tests/realtime/boardEvents.test.js, card:created); nothing reaches the outsider.
    const created = nextEvent(member, 'card:created', 3000);
    const outsiderSaw = nextEvent(outsider, 'card:created', 1000);
    const board = (await request(app).get(`/api/boards/${t.board.id}`).set('Authorization', `Bearer ${t.tokens.owner}`).expect(200)).body.data;
    const response = await request(app).post(`/api/boards/${t.board.id}/cards`).set('Authorization', `Bearer ${t.tokens.owner}`)
      .send({ listId: board.lists[0].id, title: 'Over Redis', position: 1, clientMutationId: 'm_redis_1' }).expect(201);
    expect(await created).toEqual({ boardId: t.board.id, version: 2, actorId: String(t.owner._id), clientMutationId: 'm_redis_1', card: response.body.data.card });
    expect(await outsiderSaw).toBeUndefined();
  });

  test('a broadcast on one instance reaches a socket connected to the other', async () => {
    const shared = new FakeRedisServer();
    const b = await startInstance(sharedRedis(shared).options);
    const a = await startInstance(sharedRedis(shared).options);
    const t = await team(a);
    const onB = await connected(b.connect({ token: t.tokens.member }));
    expect(await join(onB, { boardId: t.board.id })).toEqual({ version: 1 });
    const received = nextEvent(onB, 'probe', 3000);
    a.realtime.io.to(room(t.board.id)).emit('probe', 'from A');
    expect(await received).toBe('from A');
  });
});

describe('QR sign-in across instances', () => {
  const qrClient = (instance, secret) => connectClient(`http://127.0.0.1:${instance.server.address().port}/qr-login`, { auth: { secret }, transports: ['websocket'], reconnection: false, forceNew: true });
  const heard = (client, status, ms = 3000) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    client.on('qr:status', (event) => { if (event.status === status) { clearTimeout(timer); resolve(event); } });
  });
  const create = () => request(app).post('/api/auth/qr').set('Origin', CLIENT_URL).expect(201).then((r) => r.body.data);
  const claim = (secret) => request(app).post('/api/auth/qr/claim').set('Origin', CLIENT_URL).send({ secret }).then((r) => r.body.data);

  test('approved through one instance: the browser waiting on the other hears it at once and signs in', async () => {
    const shared = new FakeRedisServer();
    const b = await startInstance(sharedRedis(shared).options);
    const a = await startInstance(sharedRedis(shared).options); // the one HTTP requests publish through
    const approver = await person('Tirth', 1, passwordHash);
    await workspaceOf(approver, 'team-3');
    const token = await signIn(approver);
    const code = await create();
    const waiting = await connected(qrClient(b, code.secret));
    try {
      const scanned = heard(waiting, 'scanned');
      await request(app).post('/api/auth/qr/scan').set('Authorization', `Bearer ${token}`).send({ token: code.token }).expect(200);
      expect(await scanned).toEqual({ status: 'scanned' });
      const approved = heard(waiting, 'approved');
      await request(app).post('/api/auth/qr/approve').set('Authorization', `Bearer ${token}`).send({ token: code.token, code: code.matchCode }).expect(200);
      expect(await approved).toEqual({ status: 'approved' });
      expect((await claim(code.secret)).status).toBe('signed-in');
      expect(a.realtime.adapter.mode()).toBe('redis');
    } finally {
      waiting.disconnect();
    }
  });

  test('during a Redis outage the other instance misses the event, and the browser still signs in by asking', async () => {
    const shared = new FakeRedisServer();
    const redisB = sharedRedis(shared);
    const redisA = sharedRedis(shared);
    const b = await startInstance(redisB.options);
    await startInstance(redisA.options);
    const approver = await person('Tirth', 1, passwordHash);
    await workspaceOf(approver, 'team-3');
    const token = await signIn(approver);
    const code = await create();
    const waiting = await connected(qrClient(b, code.secret));
    try {
      shared.setUp(false);
      redisA.setStatus('reconnecting');
      redisB.setStatus('reconnecting');
      const approved = heard(waiting, 'approved', 1500);
      await request(app).post('/api/auth/qr/scan').set('Authorization', `Bearer ${token}`).send({ token: code.token }).expect(200);
      await request(app).post('/api/auth/qr/approve').set('Authorization', `Bearer ${token}`).send({ token: code.token, code: code.matchCode }).expect(200);
      expect(await approved).toBeNull(); // nothing crossed over without Redis
      // The state is in MongoDB, so the browser's next check (any instance) signs it in.
      expect((await claim(code.secret)).status).toBe('signed-in');
    } finally {
      waiting.disconnect();
    }
  });
});

describe('Redis connection changes', () => {
  test('Redis connects after startup: the Streams adapter is installed once, and connected sockets keep their rooms', async () => {
    const shared = new FakeRedisServer();
    const b = await startInstance(sharedRedis(shared).options);
    const redis = sharedRedis(shared, { connected: false });
    const a = await startInstance(redis.options);
    const t = await team(a);
    const member = await connected(a.connect({ token: t.tokens.member }));
    expect(await join(member, { boardId: t.board.id })).toEqual({ version: 1 });
    expect(a.realtime.adapter.mode()).toBe('memory');

    redis.setStatus('connected');
    expect(a.realtime.adapter.mode()).toBe('redis');
    expect(adapterOf(a).constructor.name).toBe('RedisStreamsAdapter');
    // (B logged its own, at startup, first.)
    expect(logs.records.filter((r) => r.event === 'realtime.redis_adapter').at(-1).msg).toContain('1 connected socket(s) kept their rooms');
    // The rooms joined before are in the new adapter, and the socket's own reference moved with them.
    const [socket] = a.realtime.io.of('/').sockets.values();
    expect(socket.adapter).toBe(adapterOf(a));
    expect([...socket.rooms]).toEqual(expect.arrayContaining([room(t.board.id), `user:${t.member._id}`]));

    // Local and cross-instance events reach it without reconnecting.
    const local = nextEvent(member, 'probe', 3000);
    a.realtime.io.to(room(t.board.id)).emit('probe', 'local');
    expect(await local).toBe('local');
    await pause(50); // the adapter's stream reader starts on its own copy of the client
    const remote = nextEvent(member, 'probe', 3000);
    b.realtime.io.to(room(t.board.id)).emit('probe', 'from B');
    expect(await remote).toBe('from B');

    // A socket that joins later joins through the new adapter.
    const owner = await connected(a.connect({ token: t.tokens.owner }));
    expect(await join(owner, { boardId: t.board.id })).toEqual({ version: 1 });
    expect(adapterOf(a).rooms.get(room(t.board.id)).size).toBe(2);
  });

  test('repeated status changes never install a second adapter or add listeners', async () => {
    const redis = sharedRedis(new FakeRedisServer(), { connected: false });
    const a = await startInstance(redis.options);
    for (const status of ['connecting', 'connected', 'reconnecting', 'connected', 'disconnected', 'reconnecting', 'connected', 'connected']) redis.setStatus(status);
    expect(redis.createAdapter).toHaveBeenCalledTimes(1);
    expect(redis.listeners.size).toBe(1);
    const nsp = a.realtime.io.of('/');
    const channel = `syncspace:socket.io#/#`;
    await pause(20);
    expect(redis.main.server.subscribers(channel)).toHaveLength(1);
    expect(nsp.adapter.constructor.name).toBe('RedisStreamsAdapter');
    expect(logs.records.filter((r) => r.event === 'realtime.redis_adapter')).toHaveLength(1);
    // Two outages above: one warning and one recovery notice each, however many statuses between.
    expect(logs.records.filter((r) => r.event === 'realtime.redis_adapter_degraded')).toHaveLength(2);
    expect(logs.records.filter((r) => r.event === 'realtime.redis_adapter_resumed')).toHaveLength(2);
  });

  test('an outage after setup: this instance keeps delivering at once, and cross-instance delivery resumes without a restart', async () => {
    const shared = new FakeRedisServer();
    const redisB = sharedRedis(shared);
    const redisA = sharedRedis(shared);
    const b = await startInstance(redisB.options);
    const a = await startInstance(redisA.options);
    const t = await team(a);
    const onA = await connected(a.connect({ token: t.tokens.member }));
    expect(await join(onA, { boardId: t.board.id })).toEqual({ version: 1 });
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      shared.setUp(false);
      redisA.setStatus('reconnecting');
      redisB.setStatus('reconnecting');
      expect(events()).toContain('realtime.redis_adapter_degraded');

      // Local delivery does not wait for Redis.
      const started = Date.now();
      const local = nextEvent(onA, 'probe', 3000);
      a.realtime.io.to(room(t.board.id)).emit('probe', 'during the outage');
      expect(await local).toBe('during the outage');
      expect(Date.now() - started).toBeLessThan(500);
      // fetchSockets() (used to deliver board events) answers with this instance's sockets.
      expect((await a.realtime.io.in(room(t.board.id)).fetchSockets()).map((s) => s.id)).toEqual([onA.id]);
      // The other instance cannot reach it while Redis is down; nothing crashes.
      const missed = nextEvent(onA, 'probe', 400);
      b.realtime.io.to(room(t.board.id)).emit('probe', 'lost');
      expect(await missed).toBeUndefined();

      // Redis is back: same adapter, cross-instance delivery again.
      const adapterBefore = adapterOf(a);
      shared.setUp(true);
      redisA.setStatus('connected');
      redisB.setStatus('connected');
      expect(adapterOf(a)).toBe(adapterBefore);
      expect(redisA.createAdapter).toHaveBeenCalledTimes(1);
      expect(events()).toContain('realtime.redis_adapter_resumed');
      await pause(50);
      const resumed = nextEvent(onA, 'probe', 3000);
      b.realtime.io.to(room(t.board.id)).emit('probe', 'after the outage');
      expect(await resumed).toBe('after the outage');
      await pause(20);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('the guarded client', () => {
  test('fails at once while Redis is down, and never leaves an unhandled rejection', async () => {
    const server = new FakeRedisServer();
    const client = new FakeRedisClient(server);
    let ready = false;
    const guarded = guardClient(client, { ready: () => ready });
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      guarded.publish('channel', Buffer.from('x')); // the adapter never awaits PUBLISH
      await expect(guarded.xAdd('stream', '*', { a: '1' })).rejects.toThrow('Redis is not connected');
      expect(client.commands).toEqual([]); // nothing was sent
      ready = true;
      await expect(guarded.xAdd('stream', '*', { a: '1' })).resolves.toMatch(/^\d+-\d+$/);
      // Not guarded: duplicate() and properties are the client's own.
      expect(guarded.duplicate()).toBeInstanceOf(FakeRedisClient);
      expect(guarded.isOpen).toBe(true);
      await pause(20);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  test('a command Redis does not answer is given up after the timeout', async () => {
    const hanging = { xAdd: () => new Promise(() => {}), sSubscribe() {} };
    const guarded = guardClient(hanging, { ready: () => true, timeoutMs: 30 });
    await expect(guarded.xAdd('stream', '*', {})).rejects.toThrow('Redis did not answer within 30 ms');
  });
});

describe('shutdown', () => {
  test('Socket.io and its adapter close first; the shared Redis client is closed after, by the server', async () => {
    const shared = new FakeRedisServer();
    const redis = sharedRedis(shared);
    const order = [];
    const signals = new EventEmitter();
    let exited;
    const done = new Promise((resolve) => { exited = resolve; });
    let realtime;
    const started = await startServer({
      app,
      port: 0,
      connect: async () => {},
      // As src/server.js: Redis is closed in disconnect(), after attach's close().
      disconnect: async () => {
        order.push(`redis closed (adapter listeners left: ${redis.listeners.size})`);
        redis.main.disconnect();
      },
      attach: (server) => {
        realtime = attachRealtime(server, { clientUrl: CLIENT_URL, redis: redis.options });
        return { close: async () => { await realtime.close(); order.push(`socket.io closed (main client open: ${redis.main.isOpen})`); } };
      },
      logger: { log() {}, warn() {}, error() {} },
      exit: exited,
      signals,
    });
    expect(started).not.toBeNull();
    expect(realtime.adapter.mode()).toBe('redis');
    await pause(20);
    const channel = 'syncspace:socket.io#/#';
    expect(shared.subscribers(channel)).toHaveLength(1);

    signals.emit('SIGTERM');
    expect(await done).toBe(0);
    expect(order).toEqual(['socket.io closed (main client open: true)', 'redis closed (adapter listeners left: 0)']);
    await pause(20);
    // The adapter's own subscriber connection ended with it.
    expect(shared.subscribers(channel)).toHaveLength(0);
    expect(redis.main.isOpen).toBe(false);
  });
});

describe('logs', () => {
  test('never show a Redis URL or credentials', async () => {
    const redis = sharedRedis(new FakeRedisServer(), { connected: false });
    redis.main.options = { url: 'redis://cache-user:Hidden-Redis-Pa55@cache.internal:6379' };
    const a = await startInstance(redis.options);
    redis.setStatus('connected');
    redis.setStatus('reconnecting');
    redis.setStatus('connected');
    await a.stop();
    for (const part of ['Hidden-Redis-Pa55', 'cache-user', 'cache.internal', 'redis://']) expect(logs.text()).not.toContain(part);
  });
});
