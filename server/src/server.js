import app from './app.js';
import { env } from './config/env.js';

const server = app.listen(env.port, (error) => {
  if (error) {
    const reason =
      error.code === 'EADDRINUSE' ? `port ${env.port} is already in use` : error.message;
    console.error(`Server failed to start: ${reason}`);
    process.exit(1);
  }

  console.log(`Server running on port ${env.port} (${env.nodeEnv})`);
});

// Let active requests finish before the process exits.
function shutdown() {
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
