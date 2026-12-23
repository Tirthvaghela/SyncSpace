// In-process counters for GET /api/health/metrics (Phase 21, agreed with Manish). Each server
// instance keeps its own since it started; a monitor reads each instance. Only counts, durations
// and states: never ids of people, content, queries or tokens. Route names are Express templates
// ("/api/notes/:id"), so their number is bounded.

const LATENCY_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];
const MAX_ROUTES = 200;
const startedAt = Date.now();

let counters;
let gauges;
let http;
let jobs;

/** Back to zero (tests). */
export function resetMetrics() {
  counters = new Map();
  gauges = new Map();
  http = { byStatus: {}, buckets: new Array(LATENCY_BUCKETS_MS.length + 1).fill(0), totalMs: 0, count: 0, routes: new Map() };
  jobs = new Map();
}
resetMetrics();

/** Adds `by` to the counter `name` (such as "sockets.auth_failures"). */
export function count(name, by = 1) { counters.set(name, (counters.get(name) ?? 0) + by); }
/** Sets the gauge `name` (such as "sockets.connected"). */
export function gauge(name, value) { gauges.set(name, value); }
export const counterValue = (name) => counters.get(name) ?? 0;
export const gaugeValue = (name) => gauges.get(name);

/** One finished HTTP request: its route template (or "unmatched"), status and duration. */
export function recordRequest(route, status, ms) {
  const statusClass = `${Math.floor(status / 100)}xx`;
  http.byStatus[statusClass] = (http.byStatus[statusClass] ?? 0) + 1;
  const bucket = LATENCY_BUCKETS_MS.findIndex((limit) => ms <= limit);
  http.buckets[bucket === -1 ? LATENCY_BUCKETS_MS.length : bucket] += 1;
  http.totalMs += ms;
  http.count += 1;
  const key = http.routes.has(route) || http.routes.size < MAX_ROUTES ? route : 'other';
  const entry = http.routes.get(key) ?? { count: 0, errors: 0, totalMs: 0, maxMs: 0 };
  entry.count += 1;
  if (status >= 500) entry.errors += 1;
  entry.totalMs += ms;
  entry.maxMs = Math.max(entry.maxMs, ms);
  http.routes.set(key, entry);
}

/**
 * One run of a background job (`name` such as "dueReminders"): whether it worked, how long it
 * took, a safe summary of what it did, and the error's name and message when it failed.
 */
export function recordJob(name, { ok, ms, summary, error }) {
  const job = jobs.get(name) ?? { runs: 0, failures: 0, consecutiveFailures: 0, lastRunAt: null, lastSuccessAt: null, lastFailureAt: null, lastDurationMs: null, lastError: null, lastSummary: null };
  const now = new Date().toISOString();
  job.runs += 1;
  job.lastRunAt = now;
  job.lastDurationMs = Math.round(ms);
  if (ok) {
    job.consecutiveFailures = 0;
    job.lastSuccessAt = now;
    if (summary) job.lastSummary = summary;
  } else {
    job.failures += 1;
    job.consecutiveFailures += 1;
    job.lastFailureAt = now;
    job.lastError = error ?? null;
  }
  jobs.set(name, job);
}

const round = (n) => Math.round(n * 10) / 10;

/** Everything, as GET /api/health/metrics answers it (without the parts added there). */
export function metricsSnapshot() {
  return {
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    http: {
      requests: http.count,
      byStatus: http.byStatus,
      averageMs: http.count ? round(http.totalMs / http.count) : null,
      latencyMs: Object.fromEntries([...LATENCY_BUCKETS_MS.map((limit, i) => [`le${limit}`, http.buckets[i]]), ['over5000', http.buckets.at(-1)]]),
      routes: Object.fromEntries([...http.routes].map(([route, e]) => [route, { count: e.count, errors: e.errors, averageMs: round(e.totalMs / e.count), maxMs: round(e.maxMs) }])),
    },
    counters: Object.fromEntries(counters),
    gauges: Object.fromEntries(gauges),
    jobs: Object.fromEntries(jobs),
  };
}
