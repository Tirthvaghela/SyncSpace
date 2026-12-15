import mongoose from 'mongoose';
import { isDatabaseConnected } from '../config/database.js';
import { redisState } from '../config/redis.js';
import { MAX_ATTEMPTS, readReminderConfig } from '../config/reminders.js';
import { Attachment, Board, DueReminder, Membership } from '../models/index.js';
import { activeMembers } from '../realtime/publish.js';
import { realtimeServer, workspaceRoom } from '../realtime/registry.js';
import { zonedDateAndHour } from '../utils/calendarDate.js';
import { HttpError } from '../utils/httpError.js';
import { workspaceAccess } from './boardService.js';

// Workspace monitoring (Phase 5): what owners and admins of ONE workspace may see about it. Every
// number comes from that workspace's own records, counted inside MongoDB (aggregations and capped,
// projected lists; nothing is loaded whole). Server-wide figures (process, latency, job runs,
// sockets of other workspaces) stay on Manish's operator endpoint, GET /api/health/metrics, and
// are never returned here. What can't be known reliably is returned as unavailable, with why.
//
// Sources:
// - service: the readiness check's own database test (src/controllers/healthController.js),
//   whether real-time is attached on this server, and the shared Redis connection's own state
//   (src/config/redis.js redisState: configured, status, the last error's code; never the URL).
// - people: Membership (index workspace+role); people connected now: sockets in this workspace's
//   presence room (src/realtime/presence.js), kept only for current members with it active
//   (activeMembers). One server instance, as the API runs today (README); with several instances
//   this would count this instance only, so it would have to change with the Redis adapter.
// - attachments: Attachment (workspace field). Storage is the Cloudinary-confirmed size of ready
//   files; nothing is asked of Cloudinary to show this page.
// - reminders: DueReminder through the workspace's boards. MongoDB removes reminder records 35
//   days after they are made, so totals cover that window only.
// - errors: logs go to standard output and are not stored or tied to a workspace: unavailable.

const NO_PERMISSION = "You don't have permission to do that.";
const MANAGERS = ['owner', 'admin'];
const ROLES = ['owner', 'admin', 'member', 'viewer'];
// The cleanup job runs every minute (src/jobs/attachmentCleanup.js); work waiting this much longer
// than its due time means the job is not keeping up or not running.
export const OVERDUE_MS = 5 * 60_000;
export const PROBLEM_LIMIT = 10;
export const REMINDER_RETENTION_DAYS = 35; // models/DueReminder.js, the createdAt TTL index

const unavailable = (reason) => ({ status: 'unavailable', reason });

async function people(workspaceId) {
  const rows = await Membership.aggregate([
    { $match: { workspace: workspaceId } },
    { $group: { _id: '$role', count: { $sum: 1 } } },
  ]);
  const byRole = Object.fromEntries(ROLES.map((role) => [role, rows.find((r) => r._id === role)?.count ?? 0]));
  return { members: Object.values(byRole).reduce((a, b) => a + b, 0), byRole };
}

// Distinct members with a tab showing this workspace right now, and their tabs.
async function connectedNow(workspaceId) {
  const io = realtimeServer();
  if (!io) return unavailable('Live updates are not running on this server, so connections cannot be counted.');
  try {
    const sockets = await io.in(workspaceRoom(String(workspaceId))).fetchSockets();
    const ids = [...new Set(sockets.map((s) => s.data?.identity?.userId).filter(Boolean))];
    const members = ids.length ? await activeMembers(workspaceId, ids) : new Map();
    const tabs = sockets.filter((s) => members.has(s.data?.identity?.userId)).length;
    return { status: 'available', people: members.size, tabs };
  } catch {
    return unavailable("Live connections couldn't be read just now.");
  }
}

const when = (condition, value = 1) => ({ $sum: { $cond: [condition, value, 0] } });
const is = (field, value) => ({ $eq: [`$${field}`, value] });

async function attachments(workspaceId, now) {
  const overdue = new Date(now.getTime() - OVERDUE_MS);
  const [totals = {}] = await Attachment.aggregate([
    { $match: { workspace: workspaceId } },
    { $group: {
      _id: null,
      files: when(is('status', 'ready')),
      bytes: when(is('status', 'ready'), '$size'),
      uploading: when({ $and: [is('status', 'pending'), { $gt: ['$cleanupAt', now] }] }),
      expiredUploads: when({ $and: [is('status', 'pending'), { $lte: ['$cleanupAt', now] }] }),
      expiredUploadsOverdue: when({ $and: [is('status', 'pending'), { $lte: ['$cleanupAt', overdue] }] }),
      deletionsPending: when(is('status', 'deleting')),
      deletionsRetrying: when({ $and: [is('status', 'deleting'), { $gt: ['$deleteAttempts', 0] }] }),
      deletionsOverdue: when({ $and: [is('status', 'deleting'), { $lte: ['$cleanupAt', overdue] }] }),
    } },
  ]);
  // The deletions that need a look: failed at least once, or waiting past their time. Capped and
  // projected: the file's name and the cleanup state only, never its storage id or uploader.
  const problems = await Attachment.find(
    { workspace: workspaceId, status: 'deleting', $or: [{ deleteAttempts: { $gt: 0 } }, { cleanupAt: { $lte: overdue } }] },
    { _id: 0, fileName: 1, deleteAttempts: 1, lastError: 1, cleanupAt: 1 },
  ).sort({ deleteAttempts: -1, cleanupAt: 1 }).limit(PROBLEM_LIMIT).lean();
  const n = (key) => totals[key] ?? 0;
  return {
    files: n('files'),
    bytes: n('bytes'),
    uploading: n('uploading'),
    expiredUploads: n('expiredUploads'),
    expiredUploadsOverdue: n('expiredUploadsOverdue'),
    deletions: { pending: n('deletionsPending'), retrying: n('deletionsRetrying'), overdue: n('deletionsOverdue') },
    problems: problems.map((p) => ({
      fileName: p.fileName,
      attempts: p.deleteAttempts,
      lastError: p.lastError, // a step and an HTTP status, never a credential (src/services/cloudinary.js)
      nextAttemptAt: p.cleanupAt?.toISOString() ?? null,
    })),
  };
}

const EMPTY_REMINDERS = () => ({ total: 0, sent: 0, inProgress: 0, failed: 0, skipped: 0, expired: 0 });

async function reminders(workspaceId, now) {
  let config;
  try {
    config = readReminderConfig();
  } catch {
    return unavailable('The reminder settings could not be read.');
  }
  const { date: today, hour } = zonedDateAndHour(now, config.timeZone);
  const boards = (await Board.find({ workspace: workspaceId }, { _id: 1 }).lean()).map((b) => b._id);
  const rows = boards.length ? await DueReminder.aggregate([
    { $match: { board: { $in: boards } } },
    { $group: {
      _id: {
        today: { $eq: ['$remindOn', today] },
        status: '$status',
        // Still unfinished after every attempt: the job has given up on it.
        failed: { $and: [{ $in: ['$status', ['pending', 'notified']] }, { $gte: ['$attempts', MAX_ATTEMPTS] }] },
      },
      count: { $sum: 1 },
    } },
  ]) : [];
  const dueToday = EMPTY_REMINDERS();
  const retained = EMPTY_REMINDERS();
  for (const { _id: { today: isToday, status, failed }, count } of rows) {
    const key = failed ? 'failed' : { pending: 'inProgress', notified: 'inProgress', sent: 'sent', skipped: 'skipped', expired: 'expired' }[status];
    if (!key) continue;
    for (const bucket of isToday ? [dueToday, retained] : [retained]) {
      bucket[key] += count;
      bucket.total += count;
    }
  }
  return {
    status: 'available',
    today,
    // Today's reminders are made from the configured hour; before it, none is the expected answer.
    createdForToday: hour >= config.hour,
    dueToday,
    retainedDays: REMINDER_RETENTION_DAYS,
    retained,
  };
}

/**
 * GET /api/workspace/monitoring: the person's active workspace, for its owners and admins only.
 * `now` is for tests.
 */
export async function workspaceMonitoring(user, { now = new Date() } = {}) {
  const { workspaceId, role } = await workspaceAccess(user);
  if (!MANAGERS.includes(role)) throw new HttpError(403, NO_PERMISSION);
  const id = new mongoose.Types.ObjectId(String(workspaceId));
  const [team, connected, files, due] = await Promise.all([people(id), connectedNow(id), attachments(id, now), reminders(id, now)]);
  return {
    generatedAt: now.toISOString(),
    service: {
      api: isDatabaseConnected() ? 'ready' : 'not-ready',
      liveUpdates: realtimeServer() ? 'available' : 'unavailable',
      redis: redisState(),
    },
    people: { ...team, connected },
    attachments: files,
    reminders: due,
    errors: unavailable('Server logs are written to the hosting platform and are not stored or linked to a workspace, so recent errors cannot be shown here.'),
  };
}
