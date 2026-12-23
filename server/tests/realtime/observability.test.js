import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { startAttachmentCleanup } from '../../src/jobs/attachmentCleanup.js';
import { startDueReminders } from '../../src/jobs/dueReminderScheduler.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Note } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { openDoc, resetNoteDocs, saveDoc } from '../../src/services/noteDocs.js';
import { captureLogs } from '../../src/utils/logger.js';
import { counterValue, gaugeValue, metricsSnapshot, resetMetrics } from '../../src/utils/metrics.js';
import { useTestDatabase } from '../setup/database.js';
import {
  CLIENT_URL, PASSWORD, SECRET, connected, createBoard, join, pause, person, refused, startRealtimeServer, workspaceOf,
} from './helpers.js';

// What sockets and background jobs log and count (Phase 21): sign-ins refused, connections,
// board joins refused, revoked sign-ins, delivery failures, job runs and failures, and note saves
// that fail. Never tokens, content or cursors.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

let passwordHash;
let rt;
let logs;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  resetMetrics();
  logs = captureLogs();
  rt = await startRealtimeServer();
});
afterEach(async () => {
  await rt.stop();
  logs.stop();
  resetNoteDocs();
  jest.restoreAllMocks();
});
const events = (name) => logs.records.filter((r) => r.event === name);
async function until(check, ms = 5000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for: ${check}`);
    await pause(20);
  }
}
async function login(user) {
  const res = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);
  return { token: res.body.data.accessToken, cookie: res.headers['set-cookie'].find((c) => c.startsWith('syncspace_refresh=')).split(';')[0] };
}

describe('sockets', () => {
  test('a refused sign-in is logged at info by reason and counted, never with the token', async () => {
    const forged = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.bm90LWEtcmVhbC1zaWduYXR1cmU';
    await refused(rt.connect({ token: forged }));
    await refused(rt.connect({}));
    await until(() => events('socket.auth_refused').length === 2);
    expect(events('socket.auth_refused')[0]).toMatchObject({ level: 'info', status: 401, msg: 'Socket sign-in refused: Your session has ended. Log in again.' });
    expect(counterValue('sockets.auth_failures')).toBe(2);
    expect(logs.text()).not.toContain(forged);
    expect(events('error.reported')).toEqual([]);
  });

  test('connections and disconnections are counted, with the current number as a gauge', async () => {
    const owner = await person('Tirth', 1, passwordHash);
    await workspaceOf(owner, 'team-3');
    const { token } = await login(owner);
    const a = await connected(rt.connect({ token }));
    const b = await connected(rt.connect({ token }));
    await until(() => gaugeValue('sockets.connected') === 2);
    a.disconnect();
    await until(() => gaugeValue('sockets.connected') === 1);
    expect(counterValue('sockets.connections')).toBe(2);
    expect(counterValue('sockets.disconnections')).toBe(1);
    expect(events('socket.connected')[0]).toMatchObject({ level: 'debug', userId: String(owner._id) });
    expect(events('socket.disconnected')[0]).toMatchObject({ reason: 'client namespace disconnect' });
    expect(logs.text()).not.toContain(token);
    b.disconnect();
  });

  test('a refused board join is logged and counted; a granted one is counted', async () => {
    const [owner, stranger] = await Promise.all([person('Tirth', 1, passwordHash), person('Ada', 2, passwordHash)]);
    await workspaceOf(owner, 'team-3');
    await workspaceOf(stranger, 'elsewhere');
    const tokens = { owner: (await login(owner)).token, stranger: (await login(stranger)).token };
    const board = await createBoard(tokens.owner);
    expect(await join(await connected(rt.connect({ token: tokens.owner })), { boardId: board.id })).toEqual({ version: expect.any(Number) });
    expect((await join(await connected(rt.connect({ token: tokens.stranger })), { boardId: board.id })).error.status).toBe(404);
    expect(counterValue('sockets.board_joins')).toBe(1);
    expect(counterValue('sockets.board_join_denied')).toBe(1);
    expect(events('socket.board_join_denied')[0]).toMatchObject({ level: 'info', status: 404, boardId: board.id, userId: String(stranger._id) });
  });

  test('logging out ends its connections, logged once as a revocation and counted', async () => {
    const owner = await person('Tirth', 1, passwordHash);
    await workspaceOf(owner, 'team-3');
    const session = await login(owner);
    const tab = await connected(rt.connect({ token: session.token }));
    const gone = new Promise((resolve) => { tab.once('disconnect', resolve); });
    await request(app).post('/api/auth/logout').set('Origin', CLIENT_URL).set('Cookie', session.cookie).expect(200);
    expect(await gone).toBe('io server disconnect');
    expect(events('socket.revoked')).toEqual([expect.objectContaining({ level: 'info', scope: 'session' })]);
    expect(counterValue('sockets.revoked_disconnects')).toBe(1);
    expect(logs.text()).not.toContain(session.cookie.split('=')[1]);
  });

  test('a board event that cannot be delivered is logged and counted, and the change still succeeds', async () => {
    const owner = await person('Tirth', 1, passwordHash);
    await workspaceOf(owner, 'team-3');
    const { token } = await login(owner);
    const board = await createBoard(token);
    const client = await connected(rt.connect({ token }));
    await join(client, { boardId: board.id });
    jest.spyOn(rt.realtime.io, 'in').mockImplementation(() => ({ fetchSockets: () => Promise.reject(new Error('adapter gone')) }));
    await request(app).patch(`/api/boards/${board.id}`).set('Authorization', `Bearer ${token}`).send({ name: 'Renamed', clientMutationId: 'm_obs_1' });
    const { lists } = (await request(app).get(`/api/boards/${board.id}`).set('Authorization', `Bearer ${token}`).expect(200)).body.data;
    await request(app).post(`/api/boards/${board.id}/cards`).set('Authorization', `Bearer ${token}`).send({ listId: lists[0].id, title: 'Card', position: 1, clientMutationId: 'm_obs_2' }).expect(201);
    await until(() => events('realtime.publish_failed').length >= 1);
    expect(events('realtime.publish_failed')[0]).toMatchObject({ level: 'error', msg: 'Could not publish board events: adapter gone' });
    expect(counterValue('realtime.delivery_failures')).toBeGreaterThanOrEqual(1);
  });
});

describe('background jobs and note saving', () => {
  test('a job run is recorded; a failed one is logged and kept in the metrics until a run succeeds', async () => {
    const run = jest.fn()
      .mockResolvedValueOnce({ today: '2026-12-04', created: 2, sent: 2, failed: 0 })
      .mockRejectedValueOnce(new Error('database unreachable'))
      .mockResolvedValue({ created: 0 });
    const job = startDueReminders({ intervalMs: 50, run });
    await until(() => run.mock.calls.length >= 2 && metricsSnapshot().jobs.dueReminders?.failures === 1);
    const failed = metricsSnapshot().jobs.dueReminders;
    expect(failed).toMatchObject({ failures: 1, consecutiveFailures: 1, lastError: { name: 'Error', message: 'database unreachable' }, lastSummary: { created: 2, sent: 2, failed: 0 } });
    expect(events('job.failed')[0]).toMatchObject({ level: 'error', job: 'dueReminders', msg: 'Due-date reminders failed: database unreachable' });
    expect(events('job.run')[0]).toMatchObject({ level: 'info', job: 'dueReminders', summary: { created: 2, sent: 2, failed: 0 } });
    await until(() => metricsSnapshot().jobs.dueReminders.consecutiveFailures === 0);
    await job.stop();
    expect(metricsSnapshot().jobs.dueReminders.lastSuccessAt).toEqual(expect.any(String));
    // A run with nothing to do is logged at debug only.
    expect(events('job.run').slice(1).every((r) => r.level === 'debug')).toBe(true);
  });

  test('the attachment cleanup is recorded the same way', async () => {
    const job = startAttachmentCleanup({ intervalMs: 1000, run: () => Promise.reject(new Error('Cloudinary down')) });
    await until(() => metricsSnapshot().jobs.attachmentCleanup?.failures === 1);
    await job.stop();
    expect(events('job.failed')[0]).toMatchObject({ job: 'attachmentCleanup', msg: 'Attachment cleanup failed: Cloudinary down' });
  });

  test('a note that cannot be saved is logged with its id and counted, never its content', async () => {
    const owner = await person('Tirth', 1, passwordHash);
    await workspaceOf(owner, 'team-3');
    const { token } = await login(owner);
    const board = await createBoard(token);
    const { note } = (await request(app).post('/api/notes').set('Authorization', `Bearer ${token}`).send({ boardId: board.id, title: 'Private plans', clientMutationId: 'm_obs_note' }).expect(201)).body.data;
    const entry = await openDoc(note.id);
    entry.dirty = true;
    jest.spyOn(Note, 'findOneAndUpdate').mockReturnValue({ lean: () => Promise.reject(new Error('write conflict storm')) });
    await saveDoc(entry);
    await until(() => events('notes.save_failed').length >= 1);
    expect(events('notes.save_failed')[0]).toMatchObject({ level: 'error', msg: expect.stringContaining(`Could not save a note (${note.id})`) });
    expect(counterValue('notes.save_failures')).toBeGreaterThanOrEqual(1);
    expect(logs.text()).not.toContain('Private plans');
  });
});
