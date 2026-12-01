// Runs before each test file, before the app is imported.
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
});
