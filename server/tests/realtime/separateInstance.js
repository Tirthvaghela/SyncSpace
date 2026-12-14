// One API instance with Socket.io, run as its own Node process by separateInstances.test.js, so two
// instances share nothing but the database. Environment (set by the test): MONGODB_URI (a
// throwaway in-memory MongoDB), JWT_ACCESS_SECRET, CLIENT_URL, NODE_ENV=test, every other setting
// blanked as in tests/setup/testEnv.js (no Redis, nothing from server/.env), and IDLE_SWEEP_MS.
// Prints "READY <port>" once it listens; stops on SIGTERM or when its parent goes away.
import http from 'node:http';

const { connectDatabase, disconnectDatabase } = await import('../../src/config/database.js');
await connectDatabase(process.env.MONGODB_URI);
const { default: app } = await import('../../src/app.js');
const { attachRealtime } = await import('../../src/realtime/io.js');

const server = http.createServer(app);
const realtime = attachRealtime(server, { clientUrl: process.env.CLIENT_URL, idleSweepMs: Number(process.env.IDLE_SWEEP_MS) || undefined });
server.listen(0, '127.0.0.1', () => { process.stdout.write(`READY ${server.address().port}\n`); });

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await realtime.close().catch(() => {});
  server.close();
  await disconnectDatabase().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('disconnect', stop);
process.stdin.on('end', stop); // the parent closed our stdin: it has gone
process.stdin.resume();
