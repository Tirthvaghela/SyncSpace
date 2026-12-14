import app from './app.js';
import { readAuthConfig } from './config/auth.js';
import { readCloudinaryConfig } from './config/cloudinary.js';
import { connectDatabase, disconnectDatabase } from './config/database.js';
import { connectRedis, disconnectRedis, readRedisUrl } from './config/redis.js';
import { env } from './config/env.js';
import { readMonitoringConfig } from './config/monitoring.js';
import { describeReminderConfig, readReminderConfig } from './config/reminders.js';
import { startAttachmentCleanup } from './jobs/attachmentCleanup.js';
import { startDueReminders } from './jobs/dueReminderScheduler.js';
import { startUnverifiedAccountCleanup } from './jobs/unverifiedAccountCleanup.js';
import { checkEmailTransport } from './services/email/emailService.js';
import { startServer } from './lifecycle.js';
import { attachRealtime } from './realtime/io.js';
import { configureLogger, logger } from './utils/logger.js';

let reminderConfig;

// Logging settings first, so everything after (startup messages included) uses them. An unusable
// LOG_LEVEL, LOG_FORMAT or METRICS_TOKEN stops the server before anything starts.
let monitoring;
try {
  monitoring = readMonitoringConfig();
} catch (error) {
  process.stderr.write(`Server failed to start: ${error.message}
`);
  process.exit(1);
}
configureLogger({ env: env.nodeEnv, ...(monitoring.level && { level: monitoring.level }), ...(monitoring.format && { format: monitoring.format }) });
logger.info('startup.monitoring', `Logs: ${monitoring.level ?? 'default level'}, ${monitoring.format ?? 'default format'}. Metrics endpoint: ${monitoring.metricsToken ? 'on' : 'off (no METRICS_TOKEN)'}.`);

startServer({
  app,
  port: env.port,
  nodeEnv: env.nodeEnv,
  // Checks the auth settings first, so a misconfigured server never starts.
  connect: async () => {
    readAuthConfig();
    // Fatal when emails go through Resend (always in production; in development when
    // RESEND_API_KEY and EMAIL_FROM are both set) and its settings are unusable, so a server
    // never starts half-working. Logs where emails go, never a setting's value.
    checkEmailTransport(process.env, { log: (message) => logger.info('startup.email', message) });
    // Fatal on an unusable DUE_REMINDER_* setting; every instance must use the same ones.
    reminderConfig = readReminderConfig();
    logger.info('startup.reminders', `Due-date reminders: ${describeReminderConfig(reminderConfig)}.`);
    // Fatal when only some CLOUDINARY_* settings are set; none means attachments are off.
    logger.info('startup.attachments', `File attachments: ${readCloudinaryConfig() ? 'on (Cloudinary)' : 'off (no CLOUDINARY_* settings)'}.`);
    // Fatal when REDIS_URL is set but unusable; unset means one instance, as before.
    readRedisUrl();
    await connectDatabase();
    // Optional (Redis Phase B, src/config/redis.js): waits a bounded time, never fails startup for
    // an unreachable Redis, and keeps retrying in the background. Nothing uses it yet.
    await connectRedis();
  },
  // Redis first (it may still be retrying), then the database; neither ever stops the other.
  disconnect: async () => {
    await disconnectRedis();
    await disconnectDatabase();
  },
  // Once listening: the due-date reminder job, and Socket.io on the same HTTP server. Each runs
  // without the other; on shutdown the job's current run finishes before the database closes.
  attach: (server) => {
    const reminders = startDueReminders({ config: reminderConfig });
    const attachmentCleanup = startAttachmentCleanup();
    const unverifiedCleanup = startUnverifiedAccountCleanup();
    let realtime = null;
    try {
      realtime = attachRealtime(server);
    } catch (error) {
      logger.error('startup.realtime_failed', `Real-time updates failed to start; the API runs without them: ${error.message}`, { error });
    }
    return {
      close: async () => {
        await reminders.stop();
        await attachmentCleanup.stop();
        await unverifiedCleanup.stop();
        await realtime?.close();
      },
    };
  },
});
