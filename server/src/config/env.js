import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

// Resolve server/.env from this file so it loads whatever the working directory is.
// Variables already set by the host (for example Render) take precedence.
dotenv.config({
  path: fileURLToPath(new URL('../../.env', import.meta.url)),
  quiet: true,
});

function readClientUrl() {
  const value = process.env.CLIENT_URL;
  const hint = 'Copy server/.env.example to server/.env and check CLIENT_URL.';

  if (!value) {
    throw new Error(`CLIENT_URL is not set. ${hint}`);
  }

  if (!URL.canParse(value) || !/^https?:$/.test(new URL(value).protocol)) {
    throw new Error(`CLIENT_URL must be an http(s) URL. ${hint}`);
  }

  // Browsers send the origin without a path or trailing slash.
  return new URL(value).origin;
}

function readPort() {
  const port = Number(process.env.PORT || 5000);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be a whole number between 1 and 65535.');
  }

  return port;
}

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: readPort(),
  clientUrl: readClientUrl(),
};
