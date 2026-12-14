import { jest } from '@jest/globals';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { LEASE_MS } from '../../src/config/reminders.js';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import * as models from '../../src/models/index.js';
import { outbox } from '../../src/services/email/emailService.js';
import { runDueReminders } from '../../src/services/dueReminderService.js';
import { PASSWORD_HASH } from '../setup/database.js';

// Due-date reminders against a replica set (Atlas is one): the same guarantees as on a
// standalone server, as the job uses single-document atomic updates and needs no transaction.
const { Board, Card, DueReminder, List, Membership, Notification, User, Workspace } = models;
const CONFIG = Object.freeze({ days: [3, 1, 0], hour: 8, timeZone: 'UTC' });
const at = (iso) => () => new Date(iso);
jest.setTimeout(60_000);

let replSet;
beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const { hostname } = new URL(replSet.getUri());
  if (!['127.0.0.1', 'localhost'].includes(hostname)) throw new Error(`Refusing to test against ${hostname}`);
  await connectDatabase(replSet.getUri('syncspace-test'));
  await Promise.all(Object.values(models).map((model) => model.init()));
}, 180_000);
beforeEach(() => {
  outbox.length = 0;
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
});
afterAll(async () => {
  await disconnectDatabase();
  await replSet?.stop();
});

async function team() {
  const [owner, ada, bo] = await Promise.all(['Tirth', 'Ada', 'Bo'].map((first, i) => User.create({
    name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
    passwordHash: PASSWORD_HASH, color: `var(--user-${i + 1})`, verified: true,
    notificationPreferences: { due: { inApp: true, email: true } },
  })));
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [ada, 'member'], [bo, 'member']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const board = await Board.create({ workspace: workspace._id, name: 'Sprint 14' });
  const list = await List.create({ board: board._id, name: 'To do', position: 1 });
  const cards = await Card.create(['2026-12-04', '2026-12-05', '2026-12-07'].map((dueDate, i) => ({
    displayId: `TND-${i + 1}`, board: board._id, list: list._id, position: i + 1, title: `Card ${i + 1}`, dueDate, assignees: [ada._id, bo._id],
  })));
  return { ada, bo, cards };
}
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

test('eight workers at once, three times over: one notification and one email per reminder', async () => {
  for (let round = 0; round < 3; round += 1) {
    await team();
    outbox.length = 0;
    await Promise.all(Array.from({ length: 8 }, (_, i) => runDueReminders({ config: CONFIG, clock: at('2026-12-04T09:00:00Z'), worker: `w${i}` })));
    await settle();
    expect(await Notification.countDocuments({ type: 'due' })).toBe(6);
    expect(await DueReminder.countDocuments({ status: 'sent' })).toBe(6);
    expect(outbox).toHaveLength(6);
    await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
  }
});

test('a worker that stopped after writing is replaced once its lease ends; still one of each', async () => {
  await team();
  const update = DueReminder.updateOne.bind(DueReminder);
  jest.spyOn(DueReminder, 'updateOne').mockImplementationOnce(() => Promise.reject(new Error('the process stopped')));
  await runDueReminders({ config: CONFIG, clock: at('2026-12-04T09:00:00Z'), worker: 'first' });
  DueReminder.updateOne.mockImplementation(update);
  const later = new Date(Date.parse('2026-12-04T09:00:00Z') + LEASE_MS).toISOString();
  await Promise.all(['second', 'third'].map((worker) => runDueReminders({ config: CONFIG, clock: at(later), worker })));
  await settle();
  expect(await Notification.countDocuments({ type: 'due' })).toBe(6);
  expect(await DueReminder.countDocuments({ status: 'sent' })).toBe(6);
  expect(outbox).toHaveLength(6);
});
