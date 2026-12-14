import { reportError as defaultReportError } from './services/errorReporter.js';
import { logger as structured } from './utils/logger.js';

// Starting and stopping the server, kept apart from the Express app so that importing the
// app (for example in tests) never connects to MongoDB or opens a port.
const SHUTDOWN_TIMEOUT_MS = 10_000;

// Lifecycle messages as structured records ("server.lifecycle"), keeping their wording.
const lifecycleLogger = {
  log: (message) => structured.info('server.lifecycle', message),
  warn: (message) => structured.warn('server.lifecycle', message),
  error: (message) => structured.error('server.lifecycle', message),
};

// Exits once what was written to stdout and stderr has been handed over: writes to a pipe can be
// asynchronous, and process.exit would drop the last log lines (the shutdown's own included).
// Never waits more than half a second.
function flushThenExit(code) {
  const done = () => process.exit(code);
  setTimeout(done, 500).unref();
  process.stdout.write('', () => process.stderr.write('', done));
}

// Resolves with `work`'s outcome, or with 'timeout' after `ms`; never rejects.
function within(work, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(work).then(() => 'done', (error) => ({ error })),
    new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), ms); timer.unref?.(); }),
  ]).finally(() => clearTimeout(timer));
}

function listen(app, port) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, (error) => (error ? reject(error) : resolve(server)));
  });
}

function closeServer(server, timeoutMs) {
  return new Promise((resolve) => {
    // Requests still running after the timeout are cut off, so shutdown always ends.
    const force = setTimeout(() => server.closeAllConnections(), timeoutMs);
    force.unref();
    server.close(() => {
      clearTimeout(force);
      resolve();
    });
    // Keep-alive connections with no request in progress would otherwise hold close() open.
    server.closeIdleConnections();
  });
}

const describeStartError = (error, port) => (error.code === 'EADDRINUSE' ? `port ${port} is already in use` : error.message);

/**
 * Connects to the database, then starts listening. Nothing listens until the database is
 * connected. Resolves with { server, shutdown } once listening; on failure it logs, closes
 * anything it opened, calls exit(1) and resolves with null.
 *
 * `attach(server)` adds services to the same HTTP server once it listens (Socket.io) and
 * returns an object with `close()`, called on shutdown before the server closes. If it fails,
 * the error is logged and the API keeps running without it.
 */
export async function startServer({
  app,
  port,
  connect,
  disconnect,
  nodeEnv = 'development',
  logger = lifecycleLogger,
  reportError = defaultReportError,
  exit = flushThenExit,
  signals = process,
  shutdownTimeoutMs = SHUTDOWN_TIMEOUT_MS,
  attach = () => null,
}) {
  let server = null;
  let attached = null;
  let stopping = null;

  // Runs once, however many signals arrive. Background work (real-time, jobs, open notes) gets
  // `shutdownTimeoutMs` to finish, then requests in progress get as long again; anything still
  // running after that is cut off, so shutdown always ends. `failed` makes the exit code 1.
  function shutdown(reason, { failed = false } = {}) {
    if (stopping) {
      logger.log(`Already shutting down; ignoring ${reason}`);
      return stopping;
    }
    logger.log(`Shutting down (${reason})`);
    stopping = (async () => {
      let code = failed ? 1 : 0;
      const started = Date.now();
      try {
        if (attached) {
          const outcome = await within(attached.close(), shutdownTimeoutMs);
          if (outcome === 'timeout') {
            code = 1;
            logger.error(`Background work did not stop within ${shutdownTimeoutMs} ms; continuing the shutdown without it`);
          } else if (outcome.error) {
            throw outcome.error;
          }
        }
        if (server) await closeServer(server, shutdownTimeoutMs);
      } catch (error) {
        code = 1;
        logger.error(`Closing the server failed: ${error.message}`);
      }
      try {
        await disconnect();
      } catch (error) {
        code = 1;
        logger.error(`Closing the database connection failed: ${error.message}`);
      }
      logger.log(`Shut down in ${Date.now() - started} ms (exit code ${code})`);
      exit(code);
    })();
    return stopping;
  }

  // Each handler names its own signal, whatever arguments the emitter passes.
  signals.on('SIGINT', () => { shutdown('SIGINT'); });
  signals.on('SIGTERM', () => { shutdown('SIGTERM'); });
  // An exception nothing caught, or a promise rejected with nobody to handle it, means some work
  // failed half-way on a path no request or job expected (they all handle their own failures).
  // In-memory state (open notes, presence, rooms, timers) may be inconsistent and cannot be
  // checked, so neither is lived with: it is reported, then the server shuts down as for a
  // signal (open notes are saved) and exits with 1, and the platform starts a fresh process.
  // The same as Node's own default for both since Node 15, with a clean shutdown added (Phase 22;
  // Phase 21 kept running after a rejection).
  for (const source of ['uncaughtException', 'unhandledRejection']) {
    signals.on(source, (error) => {
      reportError(error, { source });
      shutdown(source, { failed: true });
    });
  }

  try {
    await connect();
  } catch (error) {
    // connectDatabase() never puts the connection string in its messages.
    logger.error(`Server failed to start: ${error.message}`);
    await disconnect().catch(() => {});
    exit(1);
    return null;
  }

  if (stopping) return null; // a signal arrived while connecting

  try {
    server = await listen(app, port);
  } catch (error) {
    logger.error(`Server failed to start: ${describeStartError(error, port)}`);
    await disconnect().catch(() => {});
    exit(1);
    return null;
  }

  try {
    attached = attach(server);
  } catch (error) {
    logger.error(`Real-time updates failed to start; the API runs without them: ${error.message}`);
  }

  logger.log(`Server running on port ${server.address().port} (${nodeEnv})`);
  return { server, shutdown };
}
