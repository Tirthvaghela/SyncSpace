import { jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import express from 'express';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase, isDatabaseConnected } from '../../src/config/database.js';
import { startServer } from '../../src/lifecycle.js';
import app from '../../src/app.js';
import { createTestDatabaseServer } from '../setup/database.js';

const flush = () => new Promise((resolve) => { setImmediate(resolve); });

// A free port: bind one, note it, release it.
function freePort() {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const reachable = (port) => fetch(`http://127.0.0.1:${port}/api/health`).then(() => true, () => false);

// Records what happens, in order, and stands in for process.exit and process signals.
function harness(overrides = {}) {
  const events = [];
  const signals = new EventEmitter();
  const logger = { log: jest.fn(), error: jest.fn() };
  let resolveExit;
  const exited = new Promise((resolve) => { resolveExit = resolve; });
  const exit = jest.fn((code) => { events.push(`exit:${code}`); resolveExit(code); });
  const connect = jest.fn(async () => { events.push('connect'); });
  const disconnect = jest.fn(async () => { events.push('disconnect'); });
  const options = { app, port: 0, connect, disconnect, logger, exit, signals, ...overrides };
  return { events, signals, logger, exit, exited, connect, disconnect, options };
}

describe('startup', () => {
  test('connects to the database before it starts listening', async () => {
    let finishConnecting;
    const h = harness();
    const port = await freePort();
    h.options.port = port;
    h.options.connect = jest.fn(() => new Promise((resolve) => { finishConnecting = resolve; }));
    const starting = startServer(h.options);
    await flush();
    expect(await reachable(port)).toBe(false); // still connecting: no traffic accepted
    finishConnecting();
    const { server, shutdown } = await starting;
    expect(server.listening).toBe(true);
    expect(await reachable(port)).toBe(true);
    await shutdown('test');
  });

  test('never listens, logs safely and exits with 1 when the database connection fails', async () => {
    const h = harness();
    const port = await freePort();
    h.options.port = port;
    h.options.connect = jest.fn(() => connectDatabase('mongodb://admin:hunter2-secret@127.0.0.1:1/syncspace?serverSelectionTimeoutMS=300'));
    h.options.disconnect = disconnectDatabase;
    expect(await startServer(h.options)).toBeNull();
    expect(h.exit).toHaveBeenCalledWith(1);
    expect(await reachable(port)).toBe(false);
    const logged = h.logger.error.mock.calls.flat().join(' ');
    expect(logged).toContain('Server failed to start: Could not connect to MongoDB');
    expect(logged).not.toContain('hunter2-secret');
    expect(isDatabaseConnected()).toBe(false);
  }, 15_000);

  test('exits with 1 when MONGODB_URI is missing, without listening', async () => {
    const h = harness();
    h.options.connect = () => connectDatabase(process.env.MONGODB_URI); // blank in tests
    expect(await startServer(h.options)).toBeNull();
    expect(h.exit).toHaveBeenCalledWith(1);
    expect(h.logger.error.mock.calls.flat().join(' ')).toContain('MONGODB_URI is not set');
  });

  test('closes the database again when the port is taken', async () => {
    const blocker = createServer().listen(0);
    await new Promise((resolve) => { blocker.once('listening', resolve); });
    const h = harness();
    h.options.port = blocker.address().port;
    expect(await startServer(h.options)).toBeNull();
    expect(h.events).toEqual(['connect', 'disconnect', 'exit:1']);
    expect(h.logger.error.mock.calls.flat().join(' ')).toContain('is already in use');
    blocker.close();
  });

  test('importing the app neither connects to MongoDB nor listens', () => {
    expect(mongoose.connection.readyState).toBe(0);
    expect(typeof app.listen).toBe('function');
    // server.js would have registered signal handlers; importing app.js must not.
    expect(process.listenerCount('SIGTERM')).toBe(0);
    expect(process.listenerCount('SIGINT')).toBe(0);
  });
});

describe('shutdown', () => {
  test.each(['SIGTERM', 'SIGINT'])('on %s, stops listening, then disconnects, then exits with 0', async (signal) => {
    const h = harness();
    const { server } = await startServer(h.options);
    const { port } = server.address();
    h.signals.emit(signal);
    expect(await h.exited).toBe(0);
    expect(h.events).toEqual(['connect', 'disconnect', 'exit:0']);
    expect(server.listening).toBe(false);
    expect(await reachable(port)).toBe(false);
  });

  test('runs only once when signals repeat', async () => {
    const h = harness();
    await startServer(h.options);
    h.signals.emit('SIGTERM');
    h.signals.emit('SIGINT');
    h.signals.emit('SIGTERM');
    await h.exited;
    await flush();
    expect(h.disconnect).toHaveBeenCalledTimes(1);
    expect(h.exit).toHaveBeenCalledTimes(1);
    expect(h.logger.log.mock.calls.flat().filter((line) => line.startsWith('Already shutting down'))).toHaveLength(2);
  });

  test('a signal during startup stops it before it listens', async () => {
    let finishConnecting;
    const h = harness();
    h.options.connect = jest.fn(() => new Promise((resolve) => { finishConnecting = resolve; }));
    const starting = startServer(h.options);
    await flush();
    h.signals.emit('SIGTERM');
    finishConnecting();
    expect(await starting).toBeNull();
    expect(await h.exited).toBe(0);
    expect(h.disconnect).toHaveBeenCalledTimes(1);
  });

  test('lets a running request finish, then ends a request that hangs', async () => {
    const slow = express();
    slow.get('/slow', (req, res) => { setTimeout(() => res.send('done'), 150); });
    slow.get('/hang', () => {});
    const h = harness({ app: slow, shutdownTimeoutMs: 400 });
    const { server } = await startServer(h.options);
    const base = `http://127.0.0.1:${server.address().port}`;
    const finished = fetch(`${base}/slow`).then((r) => r.text());
    const hanging = fetch(`${base}/hang`).then(() => 'answered', () => 'cut off');
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    const started = Date.now();
    h.signals.emit('SIGTERM');
    expect(await finished).toBe('done');
    expect(await hanging).toBe('cut off');
    expect(await h.exited).toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('exits with 1 when closing the database fails', async () => {
    const h = harness();
    h.options.disconnect = jest.fn(async () => { throw new Error('socket hang up'); });
    await startServer(h.options);
    h.signals.emit('SIGTERM');
    expect(await h.exited).toBe(1);
    expect(h.logger.error.mock.calls.flat().join(' ')).toContain('Closing the database connection failed: socket hang up');
  });
});

describe('with the test database', () => {
  let database;

  beforeAll(async () => {
    database = await createTestDatabaseServer();
  }, 180_000);

  afterAll(async () => {
    await disconnectDatabase();
    await database?.stop();
  });

  test('starts, is ready, and disconnects the database on shutdown', async () => {
    const h = harness({ connect: () => connectDatabase(database.getUri('syncspace-test')), disconnect: disconnectDatabase });
    const { server } = await startServer(h.options);
    expect(isDatabaseConnected()).toBe(true);
    const base = `http://127.0.0.1:${server.address().port}`;
    expect((await fetch(`${base}/api/health`)).status).toBe(200);
    const ready = await fetch(`${base}/api/health/ready`);
    expect(ready.status).toBe(200);
    expect((await ready.json()).data).toMatchObject({ status: 'ready', database: 'connected' });

    h.signals.emit('SIGTERM');
    expect(await h.exited).toBe(0);
    expect(mongoose.connection.readyState).toBe(0);
    expect(server.listening).toBe(false);
  });
});

describe('attached services (Socket.io)', () => {
  test('attaches to the listening server and closes before the server does', async () => {
    const h = harness();
    let attachedTo = null;
    h.options.attach = jest.fn((server) => {
      attachedTo = server;
      h.events.push(`attach:${server.listening}`);
      return { close: jest.fn(async () => { h.events.push(`close-attached:${server.listening}`); }) };
    });
    const { server, shutdown } = await startServer(h.options);
    expect(attachedTo).toBe(server);
    await shutdown('test');
    expect(h.events).toEqual(['connect', 'attach:true', 'close-attached:true', 'disconnect', 'exit:0']);
  });

  test('a failure to attach is logged and the API keeps running', async () => {
    const h = harness();
    h.options.attach = () => { throw new Error('port of the moon'); };
    const { server, shutdown } = await startServer(h.options);
    expect(h.logger.error).toHaveBeenCalledWith('Real-time updates failed to start; the API runs without them: port of the moon');
    expect(await reachable(server.address().port)).toBe(true);
    await shutdown('test');
    expect(await h.exited).toBe(0);
  });

  test('without an attach option nothing else is started', async () => {
    const h = harness();
    const { shutdown } = await startServer(h.options);
    await shutdown('test');
    expect(h.events).toEqual(['connect', 'disconnect', 'exit:0']);
  });
});

describe('crashes and slow background work (Phase 21)', () => {
  test('an unhandled rejection is reported, then the server shuts down cleanly and exits with 1 (Phase 22)', async () => {
    const reportError = jest.fn();
    const close = jest.fn(async () => { h.events.push('close-attached'); });
    const h = harness({ reportError, attach: () => ({ close }) });
    const { server } = await startServer(h.options);
    const reason = new Error('nobody caught me');
    h.signals.emit('unhandledRejection', reason);
    h.signals.emit('unhandledRejection', new Error('a second one')); // already stopping: one shutdown
    expect(await h.exited).toBe(1);
    expect(reportError).toHaveBeenCalledWith(reason, { source: 'unhandledRejection' });
    expect(h.events).toEqual(['connect', 'close-attached', 'disconnect', 'exit:1']);
    expect(h.exit).toHaveBeenCalledTimes(1);
    expect(server.listening).toBe(false);
  });

  test('an uncaught exception is reported, then the server shuts down cleanly and exits with 1', async () => {
    const reportError = jest.fn();
    const close = jest.fn(async () => { h.events.push('close-attached'); });
    const h = harness({ reportError, attach: () => ({ close }) });
    const { server } = await startServer(h.options);
    const error = new Error('state unknown');
    h.signals.emit('uncaughtException', error);
    h.signals.emit('SIGTERM'); // a signal on top changes nothing
    expect(await h.exited).toBe(1);
    expect(reportError).toHaveBeenCalledWith(error, { source: 'uncaughtException' });
    expect(h.events).toEqual(['connect', 'close-attached', 'disconnect', 'exit:1']);
    expect(server.listening).toBe(false);
  });

  test('background work that never stops is given up after the timeout; requests and the database still close', async () => {
    const h = harness({ shutdownTimeoutMs: 300, attach: () => ({ close: () => new Promise(() => {}) }) });
    const { server } = await startServer(h.options);
    const started = Date.now();
    h.signals.emit('SIGTERM');
    expect(await h.exited).toBe(1);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(h.disconnect).toHaveBeenCalledTimes(1);
    expect(server.listening).toBe(false);
    expect(h.logger.error.mock.calls.flat().join(' ')).toContain('Background work did not stop within 300 ms');
  });

  test('the shutdown logs its reason and, at the end, how long it took and the exit code', async () => {
    const h = harness();
    await startServer(h.options);
    h.signals.emit('SIGTERM');
    expect(await h.exited).toBe(0);
    const lines = h.logger.log.mock.calls.flat();
    expect(lines).toContain('Shutting down (SIGTERM)');
    expect(lines.at(-1)).toMatch(/^Shut down in \d+ ms \(exit code 0\)$/);
  });

  test('a running request and a slow job both finish within the timeout', async () => {
    const slow = express();
    slow.get('/slow', (req, res) => { setTimeout(() => res.send('done'), 150); });
    let jobDone = false;
    const h = harness({ app: slow, shutdownTimeoutMs: 1000, attach: () => ({ close: () => new Promise((resolve) => { setTimeout(() => { jobDone = true; resolve(); }, 200); }) }) });
    const { server } = await startServer(h.options);
    const finished = fetch(`http://127.0.0.1:${server.address().port}/slow`).then((r) => r.text());
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    h.signals.emit('SIGTERM');
    expect(await finished).toBe('done');
    expect(await h.exited).toBe(0);
    expect(jobDone).toBe(true);
  });
});
