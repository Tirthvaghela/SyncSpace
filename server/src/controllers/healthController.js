import { createHash, timingSafeEqual } from 'node:crypto';
import { isDatabaseConnected } from '../config/database.js';
import { redisStatus } from '../config/redis.js';
import { realtimeServer } from '../realtime/registry.js';
import { gaugeValue, metricsSnapshot } from '../utils/metrics.js';

let databaseState = null; // tests: replaces isDatabaseConnected
/** Tests only: `fn()` says whether the database is connected; null restores the real check. */
export const useDatabaseState = (fn) => { databaseState = fn; };
const databaseUp = () => (databaseState ?? isDatabaseConnected)();

// Liveness: the process is up and answering. Never depends on the database, so a short
// database outage does not get a healthy process restarted.
export function getHealth(req, res) {
  res.json({
    success: true,
    message: 'SyncSpace API is running',
    data: { status: 'ok', timestamp: new Date().toISOString() },
  });
}

// Readiness: the process can serve real requests right now, which needs the database. Nothing
// else is checked here: real-time and background jobs degrade without stopping the API, so they
// must not take an instance out of rotation (see the metrics instead). Redis is reported, as one
// status word (src/config/redis.js), but never decides readiness (docs/redis-plan.md): an outage
// must not restart healthy instances.
export function getReadiness(req, res) {
  const timestamp = new Date().toISOString();
  const redis = redisStatus();
  if (databaseUp()) {
    res.json({ success: true, message: 'SyncSpace API is ready', data: { status: 'ready', database: 'connected', redis, timestamp } });
    return;
  }
  res.status(503).json({
    success: false,
    message: 'SyncSpace API is not ready: the database is not connected',
    data: { status: 'not-ready', database: 'disconnected', redis, timestamp },
  });
}

// Constant-time comparison of two strings of any length.
const same = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
const mb = (bytes) => Math.round(bytes / 1024 / 1024);

/**
 * GET /api/health/metrics (Phase 21, agreed with Manish): this instance's counters, latency,
 * job states and dependencies, for whoever holds METRICS_TOKEN. Without the setting the route
 * does not exist (404); a wrong or missing token is 401. Read on every request, so the token can
 * be changed with a restart and never appears in a response or log.
 */
export function getMetrics(req, res) {
  const token = process.env.METRICS_TOKEN?.trim();
  if (!token) {
    res.status(404).json({ success: false, message: `Route not found: ${req.method} ${req.baseUrl}${req.path}` });
    return;
  }
  const given = /^Bearer (\S+)$/.exec(req.get('Authorization') ?? '')?.[1];
  if (!given || !same(given, token)) {
    res.status(401).json({ success: false, message: 'A valid metrics token is required.' });
    return;
  }
  const database = databaseUp() ? 'connected' : 'disconnected';
  const memory = process.memoryUsage();
  res.set('Cache-Control', 'no-store').json({
    success: true,
    message: 'OK',
    data: {
      status: database === 'connected' ? 'ok' : 'degraded',
      database,
      realtime: realtimeServer() ? 'attached' : 'not attached',
      redis: redisStatus(),
      process: { rssMb: mb(memory.rss), heapUsedMb: mb(memory.heapUsed), node: process.version, pid: process.pid },
      ...metricsSnapshot(),
      sockets: { connected: gaugeValue('sockets.connected') ?? 0 },
    },
  });
}
