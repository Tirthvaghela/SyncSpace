import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { LEASE_MS } from '../../src/config/reminders.js';
import { Card, DueReminder, Notification } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { runDueReminders } from '../../src/services/dueReminderService.js';
import { useTestDatabase } from '../setup/database.js';
import {
  SECRET, connected, createBoard, pause, person, signIn, startRealtimeServer, workspaceOf,
} from './helpers.js';

// notification:new for due-date reminders: sent to the person's own sockets exactly once, by
// whichever worker moved the reminder to "notified", however many workers run at once and
// after a worker that stopped half-way is replaced. Standalone database.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

const CONFIG = Object.freeze({ days: [3, 1, 0], hour: 8, timeZone: 'UTC' });
const at = (iso) => () => new Date(iso);
let passwordHash;
let rt;
let seq = 0;
const mid = () => { seq += 1; return `m_due_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword('correct-horse-battery-9'); });
beforeEach(async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  rt = await startRealtimeServer();
});
afterEach(async () => {
  await rt.stop();
  jest.restoreAllMocks();
});

// Ada is assigned a card due on Dec 5, and has two tabs open; Tirth (the owner) has one.
async function team() {
  const [owner, ada] = await Promise.all([person('Tirth', 1, passwordHash), person('Ada', 2, passwordHash)]);
  await workspaceOf(owner, 'team-3', [[ada, 'member']]);
  const tokens = { owner: await signIn(owner), ada: await signIn(ada) };
  const board = await createBoard(tokens.owner);
  const { lists } = (await request(app).get(`/api/boards/${board.id}`).set('Authorization', `Bearer ${tokens.owner}`)).body.data;
  const { card } = (await request(app).post(`/api/boards/${board.id}/cards`).set('Authorization', `Bearer ${tokens.owner}`)
    .send({ listId: lists[1].id, title: 'Card', position: 1, clientMutationId: mid() }).expect(201)).body.data;
  await Card.updateOne({ displayId: card.id }, { dueDate: '2026-12-05', assignees: [ada._id] });
  const sockets = [tokens.ada, tokens.ada, tokens.owner].map((token) => rt.connect({ token }));
  await Promise.all(sockets.map(connected));
  const seen = sockets.map((socket) => {
    const events = [];
    socket.on('notification:new', (payload) => events.push(payload));
    return events;
  });
  return { owner, ada, board, card, seen };
}

test('six workers at once: each of Ada\'s tabs gets the reminder once, and nobody else gets it', async () => {
  const t = await team();
  await Promise.all(Array.from({ length: 6 }, (_, i) => runDueReminders({ config: CONFIG, clock: at('2026-12-04T09:00:00Z'), worker: `w${i}` })));
  await pause(400);
  const [tab1, tab2, owner] = t.seen;
  const note = await Notification.findOne({ type: 'due' });
  const expected = {
    id: String(note._id), userId: String(t.ada._id), type: 'due', actorId: null, boardId: t.board.id, cardId: t.card.id,
    text: 'is due tomorrow', quote: null, createdAt: note.createdAt.toISOString(), read: false,
  };
  expect(tab1).toEqual([expected]);
  expect(tab2).toEqual([expected]);
  expect(owner).toEqual([]);
});

const LATER = new Date(Date.parse('2026-12-04T09:00:00Z') + LEASE_MS).toISOString();
const runAs = (worker, iso) => runDueReminders({ config: CONFIG, clock: at(iso), worker });

test('a worker paused after writing, before announcing: the one that takes over does not announce it; the writer does, once', async () => {
  const t = await team();
  const write = Notification.create.bind(Notification);
  let seenWhilePaused;
  jest.spyOn(Notification, 'create').mockImplementationOnce(async (...args) => {
    const made = await write(...args);
    await runAs('B', LATER);
    await pause(200);
    seenWhilePaused = t.seen[0].length; // B found it written: not B's to announce
    return made;
  });
  expect(await runAs('A', '2026-12-04T09:00:00Z')).toMatchObject({ failed: 0 });
  await pause(400);
  expect(seenWhilePaused).toBe(0);
  expect(t.seen[0].map((n) => n.text)).toEqual(['is due tomorrow']);
  expect(t.seen[1].map((n) => n.text)).toEqual(['is due tomorrow']);
});

test('a worker paused after renewing its lease while the card was completed: what it writes is removed, never announced', async () => {
  const t = await team();
  const update = DueReminder.updateOne.bind(DueReminder);
  let calls = 0;
  jest.spyOn(DueReminder, 'updateOne').mockImplementation(async (...args) => {
    calls += 1;
    const result = await update(...args);
    if (calls === 2) { // A renewed its lease before writing
      await Card.updateOne({ displayId: t.card.id }, { assignees: [] });
      await runAs('B', LATER);
    }
    return result;
  });
  await runAs('A', '2026-12-04T09:00:00Z');
  await pause(400);
  expect(t.seen.flat()).toEqual([]);
  expect(await Notification.countDocuments({ type: 'due' })).toBe(0);
});

test('a worker that stopped while marking it notified wrote nothing; the one that takes over writes and announces it, once', async () => {
  const t = await team();
  const update = DueReminder.updateOne.bind(DueReminder);
  jest.spyOn(DueReminder, 'updateOne').mockImplementationOnce(() => Promise.reject(new Error('the process stopped')));
  await runDueReminders({ config: CONFIG, clock: at('2026-12-04T09:00:00Z'), worker: 'first' });
  await pause(200);
  expect(t.seen[0]).toEqual([]);
  DueReminder.updateOne.mockImplementation(update);
  await runDueReminders({ config: CONFIG, clock: at(new Date(Date.parse('2026-12-04T09:00:00Z') + LEASE_MS).toISOString()), worker: 'second' });
  await runDueReminders({ config: CONFIG, clock: at('2026-12-04T12:00:00Z'), worker: 'third' });
  await pause(400);
  expect(t.seen[0].map((n) => n.text)).toEqual(['is due tomorrow']);
  expect(t.seen[1].map((n) => n.text)).toEqual(['is due tomorrow']);
  expect(await Notification.countDocuments({ type: 'due' })).toBe(1);
});
