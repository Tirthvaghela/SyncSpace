import { errorField, logger } from '../utils/logger.js';
import { recordJob } from '../utils/metrics.js';

// One run of a background job, recorded for GET /api/health/metrics (runs, failures, the last
// success and failure, duration, a summary of counts) and logged as "job.run": at info when it
// did something, at debug when there was nothing to do. A failure is rethrown for the scheduler
// to log; the error's name and message are kept with the job, never its stack or context.

const numbers = (summary) => (summary && typeof summary === 'object'
  ? Object.fromEntries(Object.entries(summary).filter(([, v]) => typeof v === 'number'))
  : null);

/** Runs `work()` as job `name`; resolves or rejects as it does. */
export async function recordedRun(name, work) {
  const started = performance.now();
  try {
    const summary = await work();
    const ms = performance.now() - started;
    const counts = numbers(summary);
    recordJob(name, { ok: true, ms, summary: counts });
    const busy = counts && Object.values(counts).some((n) => n > 0);
    logger[busy ? 'info' : 'debug']('job.run', `${name} ran in ${Math.round(ms)} ms`, { job: name, durationMs: Math.round(ms), ...(counts && { summary: counts }) });
    return summary;
  } catch (error) {
    const { name: errorName, message } = errorField(error);
    recordJob(name, { ok: false, ms: performance.now() - started, error: { name: errorName, message } });
    throw error;
  }
}

/** The structured default for a scheduler's `logger` option: `error(message)`. */
export const jobLogger = (job) => ({
  error: (message) => logger.error('job.failed', message, { job }),
});
