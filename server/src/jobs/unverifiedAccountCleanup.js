import { removeStaleUnverifiedAccounts } from '../services/auth/staleAccounts.js';
import { jobLogger, recordedRun } from './recordedRun.js';

export const UNVERIFIED_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Removes old unverified accounts (src/services/auth/staleAccounts.js) shortly after start and
 * then every `intervalMs` on this instance, until `stop()`. The first run starts on the next turn
 * of the event loop, so startup never waits for it. A run never overlaps the previous one here;
 * every delete is conditional, so several instances may run it at once. A failed run is logged
 * and counted (recordedRun: GET /api/health/metrics), and the next tick tries again; it never
 * stops the server. `stop()` resolves once the current run has finished.
 */
export function startUnverifiedAccountCleanup({
  intervalMs = UNVERIFIED_CLEANUP_INTERVAL_MS, run = removeStaleUnverifiedAccounts, logger = jobLogger('unverifiedAccountCleanup'),
} = {}) {
  let running = null;
  let stopped = false;
  const tick = () => {
    if (running || stopped) return;
    running = recordedRun('unverifiedAccountCleanup', () => run())
      .catch((error) => { logger.error(`Unverified account cleanup failed: ${error.message}`); })
      .finally(() => { running = null; });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  const first = setTimeout(tick, 0);
  first.unref?.();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      clearTimeout(first);
      await running;
    },
  };
}
