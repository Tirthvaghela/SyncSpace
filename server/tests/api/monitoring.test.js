import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { MAX_ATTEMPTS, readReminderConfig } from '../../src/config/reminders.js';
import { EventEmitter } from 'node:events';
import { connectRedis, disconnectRedis } from '../../src/config/redis.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Attachment, Board, DueReminder, Membership, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { OVERDUE_MS, PROBLEM_LIMIT } from '../../src/services/monitoringService.js';
import { zonedDateAndHour } from '../../src/utils/calendarDate.js';
import { useTestDatabase } from '../setup/database.js';

// GET /api/workspace/monitoring (Phase 5): one workspace's figures for its owners and admins,
// counted from its own records. Two workspaces are seeded with different data, so any leak from
// one to the other shows up as a wrong count. Real-time is not attached in these tests (supertest
// only), so the live figures must say "unavailable"; tests/realtime/monitoringPresence.test.js
// covers them with real sockets.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(60_000);

const { ObjectId } = mongoose.Types;
let passwordHash;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

let n = 0;
const person = (first) => {
  n += 1;
  return User.create({ name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}${n}@team3.dev`, passwordHash, color: 'var(--user-1)', verified: true });
};
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const monitoring = (token, query = '') => request(app).get(`/api/workspace/monitoring${query}`).set('Authorization', `Bearer ${token}`);
const fail = (message) => ({ success: false, message });
const today = () => zonedDateAndHour(new Date(), readReminderConfig().timeZone).date;
const minutes = (m) => new Date(Date.now() + m * 60_000);

async function workspaceWith(slug, people) {
  const workspace = await Workspace.create({ name: `Space ${slug}`, slug, badge: 'SP', owner: people[0][0]._id });
  for (const [user, role] of people) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const board = await Board.create({ workspace: workspace._id, name: 'Sprint' });
  return { workspace, board };
}

let seq = 0;
const file = (ws, board, status, fields = {}) => {
  seq += 1;
  return {
    workspace: ws._id, board: board._id, card: new ObjectId(), uploadedBy: new ObjectId(), fileName: `file-${seq}.pdf`,
    mimeType: 'application/pdf', size: 1000, resourceType: 'raw', publicId: `syncspace/secret-path/${seq}`, status, ...fields,
  };
};
const reminder = (board, remindOn, status, fields = {}) => ({
  card: new ObjectId(), recipient: new ObjectId(), board: board._id, dueDate: remindOn, daysBefore: 0, remindOn,
  notification: new ObjectId(), status, ...fields,
});

// Team 3: an owner, an admin, a member and a Viewer, with files and reminders of every state.
// Elsewhere: its own owner and different numbers of everything.
async function seeded() {
  const [owner, admin, member, viewer, outsider, lone] = await Promise.all(['Tirth', 'Aadarsh', 'Mimansa', 'Vera', 'Olivia', 'Nobody'].map(person));
  const team = await workspaceWith('team-3', [[owner, 'owner'], [admin, 'admin'], [member, 'member'], [viewer, 'viewer']]);
  const elsewhere = await workspaceWith('elsewhere', [[outsider, 'owner']]);
  const t = team.workspace;
  const b = team.board;
  await Attachment.insertMany([
    file(t, b, 'ready', { size: 1_500_000 }),
    file(t, b, 'ready', { size: 250_000 }),
    file(t, b, 'pending', { size: 9_000_000, cleanupAt: minutes(30) }), // uploading; its declared size is not storage
    file(t, b, 'pending', { cleanupAt: minutes(-1) }), // expired, the next pass removes it
    file(t, b, 'pending', { cleanupAt: minutes(-20) }), // expired and overdue
    file(t, b, 'deleting', { cleanupAt: minutes(1) }), // waiting for its first try
    file(t, b, 'deleting', { cleanupAt: minutes(2), deleteAttempts: 3, lastError: 'Deleting a file: Cloudinary answered 500.', fileName: 'retrying.pdf' }),
    file(t, b, 'deleting', { cleanupAt: minutes(-30), fileName: 'stuck.pdf' }), // overdue, never tried
  ]);
  await Attachment.insertMany([
    file(elsewhere.workspace, elsewhere.board, 'ready', { size: 7_700_000 }),
    file(elsewhere.workspace, elsewhere.board, 'deleting', { cleanupAt: minutes(-60), deleteAttempts: 9, lastError: 'Elsewhere error', fileName: 'elsewhere.pdf' }),
  ]);
  const day = today();
  await DueReminder.insertMany([
    reminder(b, day, 'sent'),
    reminder(b, day, 'sent', { reason: 'email-off' }), // in-app sent, no email: still sent
    reminder(b, day, 'pending'),
    reminder(b, day, 'notified', { attempts: 1 }),
    reminder(b, day, 'pending', { attempts: MAX_ATTEMPTS }), // given up: failed
    reminder(b, day, 'skipped', { reason: 'preference' }),
    reminder(b, '2026-01-10', 'sent'),
    reminder(b, '2026-01-10', 'expired', { reason: 'day-passed' }),
    reminder(b, '2026-01-09', 'skipped', { reason: 'completed' }),
  ]);
  await DueReminder.insertMany([reminder(elsewhere.board, day, 'sent'), reminder(elsewhere.board, day, 'pending', { attempts: MAX_ATTEMPTS })]);
  const people = { owner, admin, member, viewer, outsider, lone };
  const tokens = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([k, u]) => [k, await signIn(u)])));
  return { ...people, team, elsewhere, tokens };
}

describe('who may see it', () => {
  test('the owner and an admin get their workspace\'s figures; never cached', async () => {
    const t = await seeded();
    for (const key of ['owner', 'admin']) {
      const response = await monitoring(t.tokens[key]).expect(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body.data.people.members).toBe(4);
    }
  });

  test('members, Viewers, people without a workspace and anonymous requests are refused, with no figures', async () => {
    const t = await seeded();
    expect((await monitoring(t.tokens.member).expect(403)).body).toEqual(fail("You don't have permission to do that."));
    expect((await monitoring(t.tokens.viewer).expect(403)).body).toEqual(fail("You don't have permission to do that."));
    expect((await monitoring(t.tokens.lone).expect(403)).body).toEqual(fail('Join a workspace first.'));
    expect((await request(app).get('/api/workspace/monitoring')).status).toBe(401);
    expect((await request(app).get('/api/workspace/monitoring').set('Authorization', 'Bearer not-a-token')).status).toBe(401);
  });

  test('another workspace can\'t be named: parameters are refused, and each owner sees only their own', async () => {
    const t = await seeded();
    for (const query of [`?workspaceId=${t.elsewhere.workspace._id}`, '?workspace=elsewhere', '?x=1']) {
      expect((await monitoring(t.tokens.owner, query).expect(400)).body).toEqual(fail('This page takes no parameters.'));
    }
    const mine = (await monitoring(t.tokens.owner).expect(200)).body.data;
    const theirs = (await monitoring(t.tokens.outsider).expect(200)).body.data;
    expect(mine.attachments.bytes).toBe(1_750_000);
    expect(theirs.attachments.bytes).toBe(7_700_000);
    expect(theirs.people.members).toBe(1);
    expect(theirs.attachments.problems.map((p) => p.fileName)).toEqual(['elsewhere.pdf']);
    expect(JSON.stringify(mine)).not.toContain('elsewhere');
    expect(theirs.reminders.dueToday).toEqual({ total: 2, sent: 1, inProgress: 0, failed: 1, skipped: 0, expired: 0 });
  });

  test('an admin demoted to member loses access at once', async () => {
    const t = await seeded();
    await monitoring(t.tokens.admin).expect(200);
    await Membership.updateOne({ user: t.admin._id }, { role: 'member' });
    expect((await monitoring(t.tokens.admin)).status).toBe(403);
  });
});

describe('what it counts', () => {
  test('people, files, cleanup and reminders, exactly as seeded, each state on its own', async () => {
    const t = await seeded();
    const data = (await monitoring(t.tokens.admin).expect(200)).body.data;
    expect(data.people).toEqual({
      members: 4, byRole: { owner: 1, admin: 1, member: 1, viewer: 1 },
      connected: { status: 'unavailable', reason: 'Live updates are not running on this server, so connections cannot be counted.' },
    });
    expect(data.service).toEqual({ api: 'ready', liveUpdates: 'unavailable', redis: { configured: false, status: 'not-configured', error: null } });
    const { problems, ...files } = data.attachments;
    expect(files).toEqual({
      files: 2, bytes: 1_750_000, uploading: 1, expiredUploads: 2, expiredUploadsOverdue: 1,
      deletions: { pending: 3, retrying: 1, overdue: 1 },
    });
    // Retried most first, then the longest waiting; only the ones that need a look.
    expect(problems.map(({ fileName, attempts, lastError }) => ({ fileName, attempts, lastError }))).toEqual([
      { fileName: 'retrying.pdf', attempts: 3, lastError: 'Deleting a file: Cloudinary answered 500.' },
      { fileName: 'stuck.pdf', attempts: 0, lastError: null },
    ]);
    expect(new Date(problems[0].nextAttemptAt).toISOString()).toBe(problems[0].nextAttemptAt);
    expect(data.reminders).toEqual({
      status: 'available',
      today: today(),
      createdForToday: zonedDateAndHour(new Date(), 'UTC').hour >= readReminderConfig().hour,
      dueToday: { total: 6, sent: 2, inProgress: 2, failed: 1, skipped: 1, expired: 0 },
      retainedDays: 35,
      retained: { total: 9, sent: 3, inProgress: 2, failed: 1, skipped: 2, expired: 1 },
    });
    expect(data.errors.status).toBe('unavailable');
    expect(new Date(data.generatedAt).toISOString()).toBe(data.generatedAt);
  });

  test('an empty workspace is all zeros, not missing figures', async () => {
    const owner = await person('Solo');
    await workspaceWith('solo', [[owner, 'owner']]);
    const data = (await monitoring(await signIn(owner)).expect(200)).body.data;
    expect(data.attachments).toEqual({ files: 0, bytes: 0, uploading: 0, expiredUploads: 0, expiredUploadsOverdue: 0, deletions: { pending: 0, retrying: 0, overdue: 0 }, problems: [] });
    expect(data.reminders.dueToday).toEqual({ total: 0, sent: 0, inProgress: 0, failed: 0, skipped: 0, expired: 0 });
  });

  test('reminder settings that can\'t be read make reminders unavailable, not zero', async () => {
    const t = await seeded();
    const saved = process.env.DUE_REMINDER_TIME_ZONE;
    process.env.DUE_REMINDER_TIME_ZONE = 'Not/A_Zone';
    try {
      const data = (await monitoring(t.tokens.owner).expect(200)).body.data;
      expect(data.reminders).toEqual({ status: 'unavailable', reason: 'The reminder settings could not be read.' });
    } finally {
      if (saved === undefined) delete process.env.DUE_REMINDER_TIME_ZONE; else process.env.DUE_REMINDER_TIME_ZONE = saved;
    }
  });

  test('a large workspace is counted in the database: only a capped, projected list is ever loaded', async () => {
    const t = await seeded();
    const many = Array.from({ length: 3000 }, () => file(t.team.workspace, t.team.board, 'deleting', { cleanupAt: minutes(-60), deleteAttempts: 1, lastError: 'Deleting a file: Cloudinary answered 503.' }));
    await Attachment.insertMany(many);
    await DueReminder.insertMany(Array.from({ length: 3000 }, () => reminder(t.team.board, '2026-01-05', 'sent')));
    const finds = jest.spyOn(Attachment, 'find');
    const reminderFinds = jest.spyOn(DueReminder, 'find');
    const data = (await monitoring(t.tokens.owner).expect(200)).body.data;
    expect(data.attachments.deletions).toEqual({ pending: 3003, retrying: 3001, overdue: 3001 });
    expect(data.attachments.problems).toHaveLength(PROBLEM_LIMIT);
    expect(data.reminders.retained.sent).toBe(3003);
    expect(finds).toHaveBeenCalledTimes(1); // the capped problem list; everything else is aggregated
    expect(reminderFinds).not.toHaveBeenCalled();
  });

  test('the overdue threshold is the documented five minutes', () => {
    expect(OVERDUE_MS).toBe(5 * 60_000);
  });
});

describe('what it never returns', () => {
  test('no storage ids, uploaders, internal ids, credentials or server-wide figures', async () => {
    const t = await seeded();
    const text = JSON.stringify((await monitoring(t.tokens.owner).expect(200)).body);
    for (const forbidden of ['publicId', 'secret-path', 'uploadedBy', 'recipient', 'notification', 'lease', '_id', 'rssMb', 'heapUsed', 'pid', 'latency', 'http', 'jobs', 'sockets', 'METRICS', 'CLOUDINARY', 'MONGODB', 'password', 'token']) {
      expect(text).not.toContain(forbidden);
    }
    // No database ids at all (24 hex characters).
    expect(text).not.toMatch(/[a-f0-9]{24}/);
  });
});

// The server's Redis connection, as src/config/redis.js keeps it, through a stand-in client (no
// Redis server): configured or not, its status, and an error code; never the URL or a credential.
describe('the Redis state', () => {
  const URL = 'redis://cache-user:s3cr3t-redis-pass@cache.internal.example:6379/0';
  class StandIn extends EventEmitter {
    constructor(options) { super(); this.options = options; this.isOpen = false; this.isReady = false; }
    connect() { this.isOpen = true; return new Promise((resolve, reject) => { this.settle = { resolve, reject }; }); }
    succeed() { this.isReady = true; this.emit('ready'); this.settle?.resolve(this); this.settle = null; }
    fail(error) { this.isReady = false; this.emit('error', error); this.emit('reconnecting'); }
    close() { this.end(); }
    destroy() { this.end(); this.settle?.resolve(this); this.settle = null; }
    end() { this.isOpen = false; this.isReady = false; this.emit('end'); }
  }
  let made;
  const createClient = (options) => { made = new StandIn(options); return made; };
  afterEach(() => disconnectRedis());

  test('configured, DNS lookup failing: reconnecting with ENOTFOUND, then connected; nothing of the URL', async () => {
    const t = await seeded();
    const read = async () => (await monitoring(t.tokens.owner).expect(200)).body;
    const startup = connectRedis({ url: URL, createClient, startupWaitMs: 20 });
    made.fail(Object.assign(new Error('getaddrinfo ENOTFOUND cache.internal.example'), { code: 'ENOTFOUND' }));
    await startup;
    const failing = await read();
    expect(failing.data.service.redis).toEqual({ configured: true, status: 'reconnecting', error: 'ENOTFOUND' });
    made.succeed();
    const fine = await read();
    expect(fine.data.service.redis).toEqual({ configured: true, status: 'connected', error: null });
    for (const body of [failing, fine]) {
      const text = JSON.stringify(body);
      for (const forbidden of ['redis://', 'cache.internal', 'cache-user', 's3cr3t', '6379', 'getaddrinfo']) expect(text).not.toContain(forbidden);
    }
  });

  test('while connecting: configured and connecting, never connected', async () => {
    const t = await seeded();
    const startup = connectRedis({ url: URL, createClient, startupWaitMs: 60_000 });
    expect((await monitoring(t.tokens.owner).expect(200)).body.data.service.redis).toEqual({ configured: true, status: 'connecting', error: null });
    made.succeed();
    await startup;
  });

  test('after Redis is closed: disconnected', async () => {
    const t = await seeded();
    const startup = connectRedis({ url: URL, createClient, startupWaitMs: 60_000 });
    made.succeed();
    await startup;
    await disconnectRedis();
    expect((await monitoring(t.tokens.owner).expect(200)).body.data.service.redis).toEqual({ configured: true, status: 'disconnected', error: null });
  });
});
