import { SCAN_INTERVAL_MS } from '../config/reminders.js';
import { runDueReminders } from '../services/dueReminderService.js';
import { jobLogger, recordedRun } from './recordedRun.js';

/**
 * Runs the due-date reminder job now and then every `intervalMs` on this server instance, until
 * `stop()`. The timer only says when to look: which reminders exist and who sends each one is
 * decided in the database (src/services/dueReminderService.js), so it is safe for every instance
 * to run this, for runs to repeat, and for a process to stop half-way. On one instance a run never
 * starts while the previous one is still going. `stop()` resolves once the current run has
 * finished, so the database can be closed after it.
 */
export function startDueReminders({ config, intervalMs = SCAN_INTERVAL_MS, run = runDueReminders, logger = jobLogger('dueReminders') } = {}) {
  let running = null;
  let stopped = false;
  const tick = () => {
    if (running || stopped) return;
    running = recordedRun('dueReminders', () => run({ config }))
      .catch((error) => { logger.error(`Due-date reminders failed: ${error.message}`); })
      .finally(() => { running = null; });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.(); // never keeps the process alive on its own
  tick();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
