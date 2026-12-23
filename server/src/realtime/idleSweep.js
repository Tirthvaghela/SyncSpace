import { endIfIdle, isFamilyActive } from '../services/auth/sessions.js';
import { logger } from '../utils/logger.js';
import { count } from '../utils/metrics.js';

// Ends real-time connections whose sign-in has ended while they were open: gone idle (20 minutes
// without activity, src/services/auth/sessions.js), revoked, or expired. The handshake already
// refuses such a sign-in; this covers sockets that were connected before, even if they never send
// anything.
//
// - One shared timer per server, not one per socket: every IDLE_SWEEP_MS it takes this instance's
//   own sockets, in both namespaces ("/" and "/notes"), groups them by sign-in (session family) and
//   asks MongoDB about each sign-in once, with isFamilyActive, the same rule as the handshake and
//   every API request. MongoDB is the only authority; nothing here counts as activity (pings,
//   messages and reconnections never move the time; only POST /api/auth/activity does).
// - A sign-in found idle is also ended (endIfIdle: revoked, and its sockets disconnected through
//   the adapter, so with Redis other instances drop theirs at once). Its sockets here, and those of
//   a sign-in already revoked or expired, are disconnected. Other sign-ins of the same person stay.
// - Every instance sweeps its own sockets, so a sign-in that ends on another instance, or while
//   Redis is down, or in "/notes" (which has no cross-instance adapter), is still enforced here
//   within one sweep.
// - If MongoDB can't be asked, nothing is assumed: the sockets stay for now, but a sign-in that
//   hasn't been confirmed active for UNCONFIRMED_LIMIT_MS is disconnected (the client then has to
//   connect again, which needs the database).
export const IDLE_SWEEP_MS = 30 * 1000;
export const UNCONFIRMED_LIMIT_MS = 2 * 60 * 1000;
const CHECKS_AT_ONCE = 25;

const namespacesOf = (io) => [io.of('/'), io.of('/notes')];

/**
 * Starts the sweep for `io`. Returns { sweep, stop }: `sweep(now?)` runs one now (resolves with
 * { checked, disconnected, failed }); `stop()` ends the timer and waits for a running sweep.
 */
export function startIdleSweep(io, { intervalMs = IDLE_SWEEP_MS, unconfirmedLimitMs = UNCONFIRMED_LIMIT_MS } = {}) {
  // When each sign-in with sockets here was last confirmed active; forgotten once it has none.
  const confirmed = new Map();
  let running = null;
  let stopped = false;

  async function check(family, userId, sockets, now) {
    try {
      if (await isFamilyActive(family, userId, now)) {
        confirmed.set(family, now.getTime());
        return 'active';
      }
    } catch (error) {
      // Not proof either way. Until the limit, the last confirmation (or the handshake) stands.
      const since = confirmed.get(family) ?? Math.min(...sockets.map((s) => s.handshake.issued));
      if (now.getTime() - since < unconfirmedLimitMs) return 'unknown';
      logger.warn('socket.session_unconfirmed', `Ended real-time connections whose sign-in could not be checked (${error?.name ?? 'Error'})`, { sockets: sockets.length });
      return 'unconfirmed';
    }
    return 'ended';
  }

  async function runSweep(now) {
    const families = new Map(); // family -> { userId, sockets }
    for (const nsp of namespacesOf(io)) {
      for (const socket of nsp.sockets.values()) {
        const identity = socket.data.identity;
        if (!identity) continue;
        const entry = families.get(identity.family) ?? { userId: identity.userId, sockets: [] };
        entry.sockets.push(socket);
        families.set(identity.family, entry);
      }
    }
    for (const family of confirmed.keys()) if (!families.has(family)) confirmed.delete(family);

    const result = { checked: families.size, disconnected: 0, failed: 0 };
    const entries = [...families];
    for (let i = 0; i < entries.length; i += CHECKS_AT_ONCE) {
      await Promise.all(entries.slice(i, i + CHECKS_AT_ONCE).map(async ([family, { userId, sockets }]) => {
        const outcome = await check(family, userId, sockets, now);
        if (outcome === 'unknown') result.failed += 1;
        if (outcome !== 'ended' && outcome !== 'unconfirmed') return;
        const live = sockets.filter((socket) => socket.connected);
        if (outcome === 'ended') {
          // Revokes it if it went idle (which also disconnects its sockets through the adapter, so
          // with Redis other instances drop theirs at once); a sign-in already revoked or expired
          // needs nothing more. A failure here still ends the sockets below.
          await endIfIdle(family, now).catch((error) => logger.warn('socket.idle_end_failed', `Could not end an idle sign-in (${error?.name ?? 'Error'})`));
        }
        for (const socket of live) if (socket.connected) socket.disconnect(true);
        result.disconnected += live.length;
        confirmed.delete(family);
      }));
    }
    if (result.disconnected) {
      count('sockets.idle_disconnects', result.disconnected);
      logger.info('socket.session_ended', 'Ended real-time connections of sign-ins that are no longer active', { sockets: result.disconnected });
    }
    if (result.failed) count('sockets.session_check_failures', result.failed);
    return result;
  }

  const sweep = (now = new Date()) => {
    running ??= runSweep(now)
      .catch((error) => {
        logger.error('socket.sweep_failed', `Real-time session check failed: ${error.message}`);
        return { checked: 0, disconnected: 0, failed: 0 };
      })
      .finally(() => { running = null; });
    return running;
  };
  const timer = setInterval(() => { if (!stopped) sweep(); }, intervalMs);
  timer.unref?.();

  return {
    sweep,
    tracked: () => confirmed.size,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
