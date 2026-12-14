import { jest } from '@jest/globals';
import { describeReminderConfig, readReminderConfig } from '../../src/config/reminders.js';
import { startDueReminders } from '../../src/jobs/dueReminderScheduler.js';
import { addDays, zonedDateAndHour } from '../../src/utils/calendarDate.js';

// The reminder settings, calendar-date helpers and the scheduler's timer, without a database.

describe('readReminderConfig', () => {
  test('defaults: 3, 1 and 0 days, from 08:00, in UTC', () => {
    expect(readReminderConfig({})).toEqual({ days: [3, 1, 0], hour: 8, timeZone: 'UTC' });
    expect(readReminderConfig({ DUE_REMINDER_DAYS: ' ', DUE_REMINDER_HOUR: '', DUE_REMINDER_TIME_ZONE: '' })).toEqual({ days: [3, 1, 0], hour: 8, timeZone: 'UTC' });
    expect(Object.isFrozen(readReminderConfig({}).days)).toBe(true);
  });

  test('reads each setting, sorting the days', () => {
    expect(readReminderConfig({ DUE_REMINDER_DAYS: '0, 7,2', DUE_REMINDER_HOUR: '18', DUE_REMINDER_TIME_ZONE: 'Asia/Kolkata' }))
      .toEqual({ days: [7, 2, 0], hour: 18, timeZone: 'Asia/Kolkata' });
    expect(readReminderConfig({ DUE_REMINDER_HOUR: '0' }).hour).toBe(0);
    expect(readReminderConfig({ DUE_REMINDER_DAYS: '30' }).days).toEqual([30]);
  });

  test.each([
    ['DUE_REMINDER_DAYS', '31'], ['DUE_REMINDER_DAYS', '-1'], ['DUE_REMINDER_DAYS', '1,1'], ['DUE_REMINDER_DAYS', '1.5'],
    ['DUE_REMINDER_DAYS', 'three'], ['DUE_REMINDER_DAYS', '1,,2'], ['DUE_REMINDER_DAYS', '0,1,2,3,4,5'],
    ['DUE_REMINDER_HOUR', '24'], ['DUE_REMINDER_HOUR', '8am'], ['DUE_REMINDER_HOUR', '-1'],
    ['DUE_REMINDER_TIME_ZONE', 'IST'], ['DUE_REMINDER_TIME_ZONE', 'EST'], ['DUE_REMINDER_TIME_ZONE', 'Mars/Olympus'], ['DUE_REMINDER_TIME_ZONE', 'Asia/'],
  ])('%s=%p is refused, naming the setting', (name, value) => {
    expect(() => readReminderConfig({ [name]: value })).toThrow(new RegExp(`^${name} must`));
  });

  test('describeReminderConfig', () => {
    expect(describeReminderConfig(readReminderConfig({}))).toBe('3, 1 and 0 days before the due date, from 08:00 UTC');
    expect(describeReminderConfig({ days: [2], hour: 18, timeZone: 'Asia/Kolkata' })).toBe('2 days before the due date, from 18:00 Asia/Kolkata');
  });
});

describe('calendar dates', () => {
  test('zonedDateAndHour around midnight and DST', () => {
    expect(zonedDateAndHour(new Date('2026-12-04T23:59:59Z'), 'UTC')).toEqual({ date: '2026-12-04', hour: 23 });
    expect(zonedDateAndHour(new Date('2026-12-05T00:00:00Z'), 'UTC')).toEqual({ date: '2026-12-05', hour: 0 });
    expect(zonedDateAndHour(new Date('2026-12-04T18:29:59Z'), 'Asia/Kolkata')).toEqual({ date: '2026-12-04', hour: 23 });
    expect(zonedDateAndHour(new Date('2026-12-04T18:30:00Z'), 'Asia/Kolkata')).toEqual({ date: '2026-12-05', hour: 0 });
    expect(zonedDateAndHour(new Date('2026-03-08T07:00:00Z'), 'America/New_York')).toEqual({ date: '2026-03-08', hour: 3 }); // 02:00 skipped
    expect(zonedDateAndHour(new Date('2026-11-01T06:00:00Z'), 'America/New_York')).toEqual({ date: '2026-11-01', hour: 1 }); // first 01:00
    expect(zonedDateAndHour(new Date('2026-11-01T05:00:00Z'), 'America/New_York')).toEqual({ date: '2026-11-01', hour: 1 }); // second 01:00 is 06:00Z; this is EDT
  });

  test('addDays across months, years and leap days', () => {
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
    expect(addDays('2027-01-02', -3)).toBe('2026-12-30');
    expect(addDays('2028-02-27', 2)).toBe('2028-02-29');
    expect(addDays('2027-02-27', 2)).toBe('2027-03-01');
    expect(addDays('2026-03-07', 1)).toBe('2026-03-08');
    expect(addDays('2026-12-04', 0)).toBe('2026-12-04');
  });
});

describe('startDueReminders', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });
  const flush = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); };

  test('runs at once, then every interval, with the settings it was given', async () => {
    const config = { days: [1], hour: 8, timeZone: 'UTC' };
    const run = jest.fn(async () => ({}));
    const job = startDueReminders({ config, intervalMs: 1000, run });
    await flush();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({ config });
    await jest.advanceTimersByTimeAsync(3000);
    expect(run).toHaveBeenCalledTimes(4);
    await job.stop();
    await jest.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(4);
  });

  test('never starts a run while the last one is going; stop() waits for it', async () => {
    let finish;
    const run = jest.fn(() => new Promise((resolve) => { finish = resolve; }));
    const job = startDueReminders({ intervalMs: 1000, run });
    await jest.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(1);
    let stopped = false;
    const stopping = job.stop().then(() => { stopped = true; });
    await flush();
    expect(stopped).toBe(false);
    finish({});
    await stopping;
    expect(stopped).toBe(true);
  });

  test('a failed run is logged and the next one still happens', async () => {
    const logger = { error: jest.fn() };
    const run = jest.fn().mockRejectedValueOnce(new Error('database unreachable')).mockResolvedValue({});
    const job = startDueReminders({ intervalMs: 1000, run, logger });
    await flush();
    expect(logger.error).toHaveBeenCalledWith('Due-date reminders failed: database unreachable');
    await jest.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(2);
    await job.stop();
  });
});
