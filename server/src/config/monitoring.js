import { LEVELS } from '../utils/logger.js';

// Logging and monitoring settings (Phase 21, agreed with Manish). All optional:
//   LOG_LEVEL      debug, info, warn, error or silent. Default: debug in development, info
//                  otherwise.
//   LOG_FORMAT     json or pretty. Default: json in production, pretty elsewhere.
//   METRICS_TOKEN  turns on GET /api/health/metrics for requests with
//                  "Authorization: Bearer <METRICS_TOKEN>"; at least 24 characters. Unset: 404.
// An unusable value stops the server at startup, naming the setting and never its value.

export const MIN_METRICS_TOKEN = 24;
const FORMATS = ['json', 'pretty'];

export function readMonitoringConfig(source = process.env) {
  const level = source.LOG_LEVEL?.trim() || null;
  if (level && !Object.hasOwn(LEVELS, level)) throw new Error('LOG_LEVEL must be debug, info, warn, error or silent.');
  const format = source.LOG_FORMAT?.trim() || null;
  if (format && !FORMATS.includes(format)) throw new Error('LOG_FORMAT must be json or pretty.');
  const metricsToken = source.METRICS_TOKEN?.trim() || null;
  if (metricsToken && (metricsToken.length < MIN_METRICS_TOKEN || /\s/.test(metricsToken))) {
    throw new Error(`METRICS_TOKEN must be at least ${MIN_METRICS_TOKEN} characters without spaces. Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`);
  }
  return { level, format, metricsToken };
}
