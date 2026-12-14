// Runs before each test file, before the app is imported.
import { configureLogger } from '../../src/utils/logger.js';
import { readFileSync } from 'node:fs';
import { parse } from 'dotenv';

const template = readFileSync(new URL('../../.env.example', import.meta.url));

// dotenv never overrides a variable that is already set, even to an empty string.
// Blanking every variable in .env.example therefore stops tests from picking up
// real credentials from server/.env. Keep .env.example complete for this to work.
for (const name of Object.keys(parse(template))) {
  process.env[name] = '';
}

Object.assign(process.env, {
  NODE_ENV: 'test',
  CLIENT_URL: 'http://localhost:5173',
  // Not in .env.example yet, so blanked here: no proxy is believed in tests.
  TRUST_PROXY: '',
  // Optional due-date reminder settings (src/config/reminders.js), not in .env.example: tests use
  // the defaults unless they pass their own.
  DUE_REMINDER_DAYS: '',
  DUE_REMINDER_HOUR: '',
  DUE_REMINDER_TIME_ZONE: '',
});

// Logs in tests (src/utils/logger.js): warnings and errors reach console.warn and console.error as
// their message alone, as they did before structured logging, so tests that silence or check
// them keep working. Tests that need other records capture them (captureLogs).
configureLogger({
  level: 'warn',
  sink: (line, record) => { (record.level === 'error' ? console.error : console.warn)(record.msg ?? record.event); },
});
