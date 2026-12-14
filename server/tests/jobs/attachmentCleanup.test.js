import { jest } from '@jest/globals';
import { startAttachmentCleanup } from '../../src/jobs/attachmentCleanup.js';

// The timer around the attachment cleanup (src/jobs/attachmentCleanup.js): runs at once and on
// every tick, never overlaps itself, survives a failing run, and stop() waits for the current run.
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('runs at once and then on each tick, one run at a time; a failure is logged and the next tick runs again', async () => {
  let runs = 0;
  let release;
  const logger = { error: jest.fn() };
  const run = jest.fn(() => {
    runs += 1;
    if (runs === 1) return new Promise((resolve) => { release = resolve; });
    if (runs === 2) return Promise.reject(new Error('Cloudinary down'));
    return Promise.resolve();
  });
  const job = startAttachmentCleanup({ intervalMs: 20, run, logger });
  await pause(100);
  expect(run).toHaveBeenCalledTimes(1); // the first run is still going
  release();
  await pause(100);
  expect(run.mock.calls.length).toBeGreaterThanOrEqual(3);
  expect(logger.error).toHaveBeenCalledWith('Attachment cleanup failed: Cloudinary down');
  await job.stop();
  const after = run.mock.calls.length;
  await pause(80);
  expect(run).toHaveBeenCalledTimes(after);
});

test('stop() resolves only once the current run has finished', async () => {
  let finished = false;
  const job = startAttachmentCleanup({ intervalMs: 1000, run: () => pause(150).then(() => { finished = true; }), logger: { error() {} } });
  await job.stop();
  expect(finished).toBe(true);
});
