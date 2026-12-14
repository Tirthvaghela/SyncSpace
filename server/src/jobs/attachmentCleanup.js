import { runAttachmentCleanup } from '../services/attachmentService.js';
import { jobLogger, recordedRun } from './recordedRun.js';

export const CLEANUP_INTERVAL_MS = 60_000;

/**
 * Runs the attachment cleanup now and then every `intervalMs` on this instance, until `stop()`:
 * uploads never confirmed expire, and files whose deletion from Cloudinary failed are tried
 * again (src/services/attachmentService.js). Each attachment is leased in the database before
 * work starts, so every instance may run this. A run never overlaps the previous one here;
 * `stop()` resolves once the current run has finished.
 */
export function startAttachmentCleanup({ intervalMs = CLEANUP_INTERVAL_MS, run = runAttachmentCleanup, logger = jobLogger('attachmentCleanup') } = {}) {
  let running = null;
  let stopped = false;
  const tick = () => {
    if (running || stopped) return;
    running = recordedRun('attachmentCleanup', () => run())
      .catch((error) => { logger.error(`Attachment cleanup failed: ${error.message}`); })
      .finally(() => { running = null; });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  tick();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
