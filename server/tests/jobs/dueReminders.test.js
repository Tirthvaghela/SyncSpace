import { jest } from '@jest/globals';
import { LEASE_MS, MAX_ATTEMPTS } from '../../src/config/reminders.js';
import { Board, Card, DueReminder, List, Membership, Notification, User, Workspace } from '../../src/models/index.js';
import { outbox } from '../../src/services/email/emailService.js';
import { reminderText, runDueReminders } from '../../src/services/dueReminderService.js';
import { PASSWORD_HASH, useTestDatabase } from '../setup/database.js';

// Due-date reminders (src/services/dueReminderService.js), run with a controlled clock and
// settings: nothing here waits for a real timer. In tests the email transport keeps emails in
// memory (`outbox`); the provider test stubs fetch, so nothing is ever sent.
useTestDatabase();
jest.setTimeout(60_000);

const CLIENT_URL = 'http://localhost:5173'; // tests/setup/testEnv.js
const UTC = Object.freeze({ days: [3, 1, 0], hour: 8, timeZone: 'UTC' });
const at = (iso) => () => new Date(iso);
const run = (iso, extra = {}) => runDueReminders({ config: UTC, clock: at(iso), ...extra });
const ON_DEC_4 = '2026-12-04T09:00:00Z'; // 09:00 UTC on Dec 4

let errors;
beforeEach(() => {
  outbox.length = 0;
  errors = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

let seq = 0;
const person = (first, extra = {}) => {
  seq += 1;
  return User.create({
    name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}${seq}@team3.dev`,
    passwordHash: PASSWORD_HASH, color: 'var(--user-1)', verified: true, ...extra,
  });
};
const setPrefs = (user, due) => User.updateOne({ _id: user._id }, { $set: { 'notificationPreferences.due': due } });

// Tirth owns team-3; Ada and Bo are members, Vera a Viewer the board is shared with, Manish a
// Viewer it is not. One board with To do, Done ("done" stage) and an archived list.
async function team() {
  const [owner, ada, bo, vera, manish] = await Promise.all(['Tirth', 'Ada', 'Bo', 'Vera', 'Manish'].map((first) => person(first)));
  const workspace = await Workspace.create({ name: 'Team 3', slug: `team-3-${seq}`, badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [ada, 'member'], [bo, 'member'], [vera, 'viewer'], [manish, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const board = await Board.create({ workspace: workspace._id, name: 'Sprint 14', viewers: [vera._id] });
  const [todo, done, old] = await List.create([
    { board: board._id, name: 'To do', position: 1 },
    { board: board._id, name: 'Done', position: 2, stage: 'done' },
    { board: board._id, name: 'Old', position: 3, archived: true },
  ]);
  return { owner, ada, bo, vera, manish, workspace, board, todo, done, old };
}
let cardNo = 100;
const card = (t, dueDate, assignees, extra = {}) => {
  cardNo += 1;
  return Card.create({ displayId: `TND-${cardNo}`, board: t.board._id, list: t.todo._id, position: cardNo, title: `Card ${cardNo}`, dueDate, assignees: assignees.map((u) => u._id), ...extra });
};
const notes = (filter = {}) => Notification.find({ type: 'due', ...filter }).sort({ _id: 1 }).lean();
const textsFor = async (user) => (await notes({ recipient: user._id })).map((n) => n.text);
const reminderOf = (c, user) => DueReminder.findOne({ card: c._id, recipient: user._id }).lean();
const emailedTo = (user) => outbox.filter((m) => m.to === user.email);
// Settles emails handed to sendInBackground.
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

// ---------------------------------------------------------------------------------------------

describe('reminder days', () => {
  test('3 days before, 1 day before and on the day, with the words the mock uses; nothing for other days', async () => {
    const t = await team();
    const cards = {};
    for (const [due, days] of [['2026-12-07', 3], ['2026-12-05', 1], ['2026-12-04', 0], ['2026-12-06', 2], ['2026-12-08', 4], ['2026-12-11', 7]]) {
      cards[days] = await card(t, due, [t.ada]);
    }
    const summary = await run(ON_DEC_4);
    expect(summary).toMatchObject({ today: '2026-12-04', created: 3, sent: 3, skipped: 0, failed: 0 });
    const byCard = new Map((await notes()).map((n) => [String(n.card), n]));
    expect(byCard.get(String(cards[3]._id))).toMatchObject({ text: 'is due in 3 days', actor: null, board: t.board._id, recipient: t.ada._id, read: false });
    expect(byCard.get(String(cards[1]._id)).text).toBe('is due tomorrow');
    expect(byCard.get(String(cards[0]._id)).text).toBe('is due today');
    expect(byCard.size).toBe(3);
  });

  test('reminderText', () => {
    expect([0, 1, 2, 3, 14].map(reminderText)).toEqual(['is due today', 'is due tomorrow', 'is due in 2 days', 'is due in 3 days', 'is due in 14 days']);
  });

  test('nothing before the hour; everything from it', async () => {
    const t = await team();
    await card(t, '2026-12-05', [t.ada]);
    expect(await run('2026-12-04T07:59:59.999Z')).toMatchObject({ created: 0, sent: 0 });
    expect(await DueReminder.countDocuments()).toBe(0);
    expect(await run('2026-12-04T08:00:00Z')).toMatchObject({ created: 1, sent: 1 });
  });

  test('configured days and hour', async () => {
    const t = await team();
    const week = await card(t, '2026-12-11', [t.ada]);
    await card(t, '2026-12-05', [t.ada]); // 1 day: not configured here
    const config = { days: [7, 2], hour: 18, timeZone: 'UTC' };
    expect(await runDueReminders({ config, clock: at('2026-12-04T17:00:00Z') })).toMatchObject({ created: 0 });
    expect(await runDueReminders({ config, clock: at('2026-12-04T18:00:00Z') })).toMatchObject({ created: 1, sent: 1 });
    expect((await notes()).map((n) => [String(n.card), n.text])).toEqual([[String(week._id), 'is due in 7 days']]);
  });

  test('a card due in 5 days gets each reminder on its own day, once', async () => {
    const t = await team();
    await card(t, '2026-12-09', [t.ada]);
    for (const day of ['04', '05', '06', '07', '08', '09', '10']) {
      for (const time of ['08:00', '12:00', '23:59']) await run(`2026-12-${day}T${time}:00Z`);
    }
    expect(await textsFor(t.ada)).toEqual(['is due in 3 days', 'is due tomorrow', 'is due today']);
  });

  test('a day with no run is not made up later: no reminder is sent late', async () => {
    const t = await team();
    await card(t, '2026-12-05', [t.ada]);
    await run('2026-12-05T09:00:00Z'); // nothing ran on Dec 2 or Dec 4
    expect(await textsFor(t.ada)).toEqual(['is due today']);
  });

  test('no reminder for a card without a due date, one already past, or one with nobody assigned', async () => {
    const t = await team();
    await card(t, null, [t.ada]);
    await card(t, '2026-12-03', [t.ada]);
    await card(t, '2026-11-01', [t.ada]);
    await card(t, '2026-12-04', []);
    expect(await run(ON_DEC_4)).toMatchObject({ created: 0, sent: 0 });
    expect(await DueReminder.countDocuments()).toBe(0);
  });
});

describe('who gets one', () => {
  test('every assignee gets their own, and only assignees', async () => {
    const t = await team();
    await card(t, '2026-12-05', [t.ada, t.bo]);
    expect(await run(ON_DEC_4)).toMatchObject({ created: 2, sent: 2 });
    expect(await textsFor(t.ada)).toEqual(['is due tomorrow']);
    expect(await textsFor(t.bo)).toEqual(['is due tomorrow']);
    expect(await notes({ recipient: { $nin: [t.ada._id, t.bo._id] } })).toEqual([]);
  });

  test('in-app turned off: no notification and no email, even with email on; not made again on later runs', async () => {
    const t = await team();
    await setPrefs(t.ada, { inApp: false, email: true });
    const c = await card(t, '2026-12-05', [t.ada, t.bo]);
    expect(await run(ON_DEC_4)).toMatchObject({ sent: 1, skipped: 1 });
    expect(await textsFor(t.ada)).toEqual([]);
    expect(emailedTo(t.ada)).toEqual([]);
    expect(await reminderOf(c, t.ada)).toMatchObject({ status: 'skipped', reason: 'preference' });
    expect(await run('2026-12-04T09:01:00Z')).toMatchObject({ created: 0, sent: 0, skipped: 0 });
  });

  test('a stored preference that is not a boolean counts as the default (in-app on)', async () => {
    const t = await team();
    await User.collection.updateOne({ _id: t.ada._id }, { $set: { 'notificationPreferences.due.inApp': 'no' } });
    await card(t, '2026-12-05', [t.ada]);
    await run(ON_DEC_4);
    expect(await textsFor(t.ada)).toEqual(['is due tomorrow']);
  });

  test('a Viewer gets one only for a board shared with them; someone in another workspace gets none', async () => {
    const t = await team();
    const c = await card(t, '2026-12-05', [t.vera, t.manish, t.bo]);
    const elsewhere = await Workspace.create({ name: 'Other', slug: `other-${seq}`, badge: 'OT', owner: t.bo._id });
    await User.updateOne({ _id: t.bo._id }, { activeWorkspace: elsewhere._id }); // Bo switched workspace
    expect(await run(ON_DEC_4)).toMatchObject({ sent: 1, skipped: 2 });
    expect(await textsFor(t.vera)).toEqual(['is due tomorrow']);
    expect(await reminderOf(c, t.manish)).toMatchObject({ status: 'skipped', reason: 'no-access' });
    expect(await reminderOf(c, t.bo)).toMatchObject({ status: 'skipped', reason: 'no-access' });
  });

  test('completed (a "done" list) and archived cards get none', async () => {
    const t = await team();
    await card(t, '2026-12-05', [t.ada], { list: t.done._id });
    await card(t, '2026-12-05', [t.ada], { list: t.old._id });
    expect(await run(ON_DEC_4)).toMatchObject({ created: 0, sent: 0 });
  });
});

describe('emails', () => {
  test('off by default: in-app only', async () => {
    const t = await team();
    await card(t, '2026-12-05', [t.ada]);
    await run(ON_DEC_4);
    await settle();
    expect(await textsFor(t.ada)).toEqual(['is due tomorrow']);
    expect(outbox).toEqual([]);
  });

  test('with due-date emails on: one email per verified assignee, with the card, the board and a link, and nothing secret', async () => {
    const t = await team();
    await Promise.all([t.ada, t.bo].map((u) => setPrefs(u, { inApp: true, email: true })));
    await User.updateOne({ _id: t.bo._id }, { verified: false });
    const c = await card(t, '2026-12-05', [t.ada, t.bo], { title: 'Ship\nthe release' });
    await run(ON_DEC_4);
    await settle();
    expect(await textsFor(t.bo)).toEqual(['is due tomorrow']); // in-app needs no verified email
    expect(outbox).toEqual([{
      to: t.ada.email,
      subject: `${c.displayId} is due tomorrow on SyncSpace`,
      text: `Hi Ada,\n\n${c.displayId}, "Ship the release", on the board Sprint 14, is due tomorrow (2026-12-05).\n\nOpen the card:\n${CLIENT_URL}/b/${t.board._id}/c/${c.displayId}\n\nYou can turn these emails off in SyncSpace, under Inbox → Notify me.\n`,
      html: expect.stringContaining(`<a href="${CLIENT_URL}/b/${t.board._id}/c/${c.displayId}"`), // the same link, as a button (layout.js)
      sentAt: expect.any(String),
    }]);
    expect(outbox[0].text).not.toMatch(/token|password|secret|Bearer|\/(verify|reset|invite)\b/i);
  });

  test('in production, through Resend (fetch stubbed): a refused email is logged with a masked address and never retried', async () => {
    const t = await team();
    await setPrefs(t.ada, { inApp: true, email: true });
    await card(t, '2026-12-05', [t.ada]);
    const saved = { NODE_ENV: process.env.NODE_ENV, RESEND_API_KEY: process.env.RESEND_API_KEY, EMAIL_FROM: process.env.EMAIL_FROM };
    Object.assign(process.env, { NODE_ENV: 'production', RESEND_API_KEY: 're_test_key_not_real', EMAIL_FROM: 'SyncSpace <no-reply@syncspace.example>' });
    try {
      const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 500 });
      await run(ON_DEC_4);
      for (let i = 0; i < 3; i += 1) await settle();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fetch.mock.calls[0][1].body).subject).toMatch(/is due tomorrow on SyncSpace$/);
      const logged = errors.mock.calls.flat().join('\n');
      expect(logged).toMatch(/^Email ".* is due tomorrow on SyncSpace" to a\*\*\*@team3\.dev failed: Resend refused the email \(HTTP 500\)\.$/m);
      expect(logged).not.toContain('re_test_key_not_real');
      await run('2026-12-04T10:00:00Z');
      for (let i = 0; i < 3; i += 1) await settle();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(await textsFor(t.ada)).toEqual(['is due tomorrow']);
    } finally {
      for (const [name, value] of Object.entries(saved)) process.env[name] = value;
    }
  });
});

describe('cards that change', () => {
  // Runs `change` just before the first reminder is claimed: after today's reminders were
  // created, before any was checked.
  const beforeClaiming = (change) => {
    const claim = DueReminder.findOneAndUpdate.bind(DueReminder);
    jest.spyOn(DueReminder, 'findOneAndUpdate').mockImplementationOnce(async (...args) => { await change(); return claim(...args); });
  };

  test('due date removed before it was sent: nothing sent, the reminder removed', async () => {
    const t = await team();
    const c = await card(t, '2026-12-05', [t.ada]);
    beforeClaiming(() => Card.updateOne({ _id: c._id }, { dueDate: null }));
    expect(await run(ON_DEC_4)).toMatchObject({ created: 1, sent: 0, removed: 1 });
    expect(await notes()).toEqual([]);
    expect(await DueReminder.countDocuments()).toBe(0);
  });

  test('due date moved to another reminder day before it was sent: only the new one is sent, on the next run', async () => {
    const t = await team();
    const c = await card(t, '2026-12-05', [t.ada]);
    beforeClaiming(() => Card.updateOne({ _id: c._id }, { dueDate: '2026-12-07' }));
    expect(await run(ON_DEC_4)).toMatchObject({ removed: 1, sent: 0 });
    expect(await run('2026-12-04T09:01:00Z')).toMatchObject({ created: 1, sent: 1 });
    expect(await textsFor(t.ada)).toEqual(['is due in 3 days']);
  });

  test('due date moved after a reminder was sent: the new date gets its own reminders, the old one is never repeated', async () => {
    const t = await team();
    const c = await card(t, '2026-12-05', [t.ada]);
    await run(ON_DEC_4);
    await Card.updateOne({ _id: c._id }, { dueDate: '2026-12-04' });
    await run('2026-12-04T15:00:00Z');
    await Card.updateOne({ _id: c._id }, { dueDate: '2026-12-05' }); // and back again
    await run('2026-12-04T16:00:00Z');
    expect(await textsFor(t.ada)).toEqual(['is due tomorrow', 'is due today']);
  });

  test('assignee removed before it was sent: not them, the others still', async () => {
    const t = await team();
    const c = await card(t, '2026-12-05', [t.ada, t.bo]);
    beforeClaiming(() => Card.updateOne({ _id: c._id }, { assignees: [t.bo._id] }));
    expect(await run(ON_DEC_4)).toMatchObject({ removed: 1, sent: 1 });
    expect(await textsFor(t.ada)).toEqual([]);
    expect(await textsFor(t.bo)).toEqual(['is due tomorrow']);
  });

  test('assignee added later the same day gets one on the next run; nobody gets a second', async () => {
    const t = await team();
    const c = await card(t, '2026-12-05', [t.ada]);
    await run(ON_DEC_4);
    await Card.updateOne({ _id: c._id }, { assignees: [t.ada._id, t.bo._id] });
    expect(await run('2026-12-04T13:00:00Z')).toMatchObject({ created: 1, sent: 1 });
    expect(await textsFor(t.ada)).toEqual(['is due tomorrow']);
    expect(await textsFor(t.bo)).toEqual(['is due tomorrow']);
  });

  test('completed before it was sent: nothing; reopened the same day: sent once', async () => {
    const t = await team();
    const c = await card(t, '2026-12-05', [t.ada]);
    beforeClaiming(() => Card.updateOne({ _id: c._id }, { list: t.done._id }));
    expect(await run(ON_DEC_4)).toMatchObject({ removed: 1, sent: 0 });
    expect(await run('2026-12-04T10:00:00Z')).toMatchObject({ created: 0 });
    await Card.updateOne({ _id: c._id }, { list: t.todo._id });
    await run('2026-12-04T11:00:00Z');
    await run('2026-12-04T12:00:00Z');
    expect(await textsFor(t.ada)).toEqual(['is due tomorrow']);
  });

  test('its list archived before it was sent: nothing', async () => {
    const t = await team();
    await card(t, '2026-12-05', [t.ada]);
    beforeClaiming(() => List.updateOne({ _id: t.todo._id }, { archived: true }));
    expect(await run(ON_DEC_4)).toMatchObject({ removed: 1, sent: 0 });
  });

  test('card deleted before it was sent: nothing, and the run carries on with the others', async () => {
    const t = await team();
    const gone = await card(t, '2026-12-05', [t.ada]);
    await card(t, '2026-12-04', [t.ada]);
    beforeClaiming(() => Card.deleteOne({ _id: gone._id }));
    expect(await run(ON_DEC_4)).toMatchObject({ removed: 1, sent: 1, failed: 0 });
    expect(await textsFor(t.ada)).toEqual(['is due today']);
  });

  test('card deleted between the in-app notification and the email: no email', async () => {
    const t = await team();
    await setPrefs(t.ada, { inApp: true, email: true });
    const c = await card(t, '2026-12-05', [t.ada]);
    // The second check (before the email) runs after the notification was written.
    const write = Notification.create.bind(Notification);
    jest.spyOn(Notification, 'create').mockImplementationOnce(async (...args) => { const made = await write(...args); await Card.deleteOne({ _id: c._id }); return made; });
    expect(await run(ON_DEC_4)).toMatchObject({ sent: 1 });
    await settle();
    expect(outbox).toEqual([]);
    expect(await reminderOf(c, t.ada)).toMatchObject({ status: 'sent', reason: 'card-deleted' });
  });
});

describe('never twice', () => {
  test('many runs, one after another: one notification and one email per person', async () => {
    const t = await team();
    await Promise.all([t.ada, t.bo].map((u) => setPrefs(u, { inApp: true, email: true })));
    await card(t, '2026-12-05', [t.ada, t.bo]);
    for (let minute = 0; minute < 10; minute += 1) await run(`2026-12-04T09:${String(minute).padStart(2, '0')}:00Z`);
    await settle();
    expect(await textsFor(t.ada)).toEqual(['is due tomorrow']);
    expect(await textsFor(t.bo)).toEqual(['is due tomorrow']);
    expect(outbox.map((m) => m.to).sort()).toEqual([t.ada.email, t.bo.email].sort());
  });

  test('many workers at once (as several server instances would), repeatedly: one each, every time', async () => {
    for (let round = 0; round < 5; round += 1) {
      const t = await team();
      await Promise.all([t.ada, t.bo].map((u) => setPrefs(u, { inApp: true, email: true })));
      const cards = await Promise.all(['2026-12-04', '2026-12-05', '2026-12-07'].map((due) => card(t, due, [t.ada, t.bo])));
      outbox.length = 0;
      const results = await Promise.all(Array.from({ length: 6 }, (_, i) => run(ON_DEC_4, { worker: `instance-${i}` })));
      await settle();
      expect(results.reduce((sum, r) => sum + r.sent, 0)).toBe(6);
      expect(results.reduce((sum, r) => sum + r.failed, 0)).toBe(0);
      for (const user of [t.ada, t.bo]) {
        expect((await textsFor(user)).sort()).toEqual(['is due in 3 days', 'is due today', 'is due tomorrow']);
        expect(emailedTo(user)).toHaveLength(3);
      }
      expect(await DueReminder.countDocuments({ card: { $in: cards.map((c) => c._id) }, status: 'sent' })).toBe(6);
      expect(errors).not.toHaveBeenCalled();
      await Promise.all([Card, DueReminder, Notification, Membership, User, Workspace, Board, List].map((m) => m.deleteMany({})));
    }
  });

  // Worker A pauses inside its own processing (at `hook`) long enough for its lease to run out;
  // worker B takes the reminder over and finishes it; then A carries on with what it had read.
  const LATER = new Date(Date.parse(ON_DEC_4) + LEASE_MS).toISOString();
  const takeOverDuring = (model, method, nthCall, before = async () => {}) => {
    const original = model[method].bind(model);
    let calls = 0;
    jest.spyOn(model, method).mockImplementation((...args) => {
      calls += 1;
      const pauseHere = calls === nthCall;
      const after = async (result) => {
        if (pauseHere) {
          await before();
          await run(LATER, { worker: 'B' });
        }
        return result;
      };
      const query = original(...args);
      // Keeps working when the caller chains .lean() (a Query) or awaits it directly.
      return { lean: () => query.lean().then(after), then: (ok, ko) => Promise.resolve(query).then(after).then(ok, ko) };
    });
  };

  test('a worker that lost its lease after writing the notification changes nothing when it carries on: one notification, one email, ever', async () => {
    const t = await team();
    await setPrefs(t.ada, { inApp: true, email: true });
    const c = await card(t, '2026-12-05', [t.ada]);
    takeOverDuring(Notification, 'create', 1);
    const a = await run(ON_DEC_4, { worker: 'A' });
    expect(a).toMatchObject({ lost: 1, sent: 0 });
    jest.restoreAllMocks();
    for (const minutes of [5, 30, 120]) await run(new Date(Date.parse(ON_DEC_4) + minutes * 60_000).toISOString());
    await settle();
    expect(await textsFor(t.ada)).toEqual(['is due tomorrow']);
    expect(emailedTo(t.ada)).toHaveLength(1);
    expect(await reminderOf(c, t.ada)).toMatchObject({ status: 'sent', reason: null });
  });

  test('a worker that lost its lease before the email step hands over no email, even if what it read said it could', async () => {
    const t = await team();
    await setPrefs(t.ada, { inApp: true, email: true });
    const c = await card(t, '2026-12-05', [t.ada]);
    // A's second check (before the email) has read the card as open; then B finds it completed.
    takeOverDuring(User, 'findById', 2, () => Card.updateOne({ _id: c._id }, { list: t.done._id }));
    expect(await run(ON_DEC_4, { worker: 'A' })).toMatchObject({ lost: 1 });
    await settle();
    expect(outbox).toEqual([]);
    expect(await reminderOf(c, t.ada)).toMatchObject({ status: 'sent', reason: 'completed' });
  });

  test('only one worker may hold a reminder: one claimed by another is left alone until its lease ends', async () => {
    const t = await team();
    const c = await card(t, '2026-12-05', [t.ada]);
    await run('2026-12-04T09:00:00Z', { worker: 'a' });
    expect(await DueReminder.countDocuments()).toBe(1);
    // Hand it back to "pending" with a live lease of someone else's, as a worker still busy with it.
    await DueReminder.updateOne({ card: c._id }, { status: 'pending', lease: 'other:1', leaseUntil: new Date('2026-12-04T09:05:00Z') });
    await Notification.deleteMany({});
    expect(await run('2026-12-04T09:04:59Z', { worker: 'b' })).toMatchObject({ sent: 0 });
    expect(await notes()).toEqual([]);
  });
});

describe('a server that stops half-way (crash, restart)', () => {
  // Makes the n-th DueReminder.updateOne call fail, as if the process had stopped there.
  const stopAtUpdate = (n) => {
    const update = DueReminder.updateOne.bind(DueReminder);
    let calls = 0;
    jest.spyOn(DueReminder, 'updateOne').mockImplementation((...args) => {
      calls += 1;
      if (calls === n) return Promise.reject(new Error('the process stopped'));
      return update(...args);
    });
  };

  test('stopped while marking it notified: nothing written yet; taken over once the lease ends, one notification and one email', async () => {
    const t = await team();
    await setPrefs(t.ada, { inApp: true, email: true });
    const c = await card(t, '2026-12-05', [t.ada]);
    stopAtUpdate(1); // pending -> notified
    expect(await run(ON_DEC_4)).toMatchObject({ failed: 1, sent: 0 });
    jest.restoreAllMocks();
    errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(await notes()).toHaveLength(0); // the notification is only written after "notified"
    // Before the lease ends nobody else touches it.
    expect(await run(new Date(Date.parse(ON_DEC_4) + LEASE_MS - 1000).toISOString())).toMatchObject({ sent: 0 });
    expect(await run(new Date(Date.parse(ON_DEC_4) + LEASE_MS).toISOString())).toMatchObject({ sent: 1 });
    await settle();
    expect(await textsFor(t.ada)).toEqual(['is due tomorrow']);
    expect(emailedTo(t.ada)).toHaveLength(1);
    expect(await reminderOf(c, t.ada)).toMatchObject({ status: 'sent', attempts: 2, reason: null });
  });

  test('stopped after the notification, before the email: the next worker sends the email only', async () => {
    const t = await team();
    await setPrefs(t.ada, { inApp: true, email: true });
    const c = await card(t, '2026-12-05', [t.ada]);
    stopAtUpdate(3); // 1: pending -> notified, 2: lease renewed before writing, 3: notified -> sent
    expect(await run(ON_DEC_4)).toMatchObject({ failed: 1 });
    jest.restoreAllMocks();
    await settle();
    expect(outbox).toEqual([]);
    expect(await reminderOf(c, t.ada)).toMatchObject({ status: 'notified' });
    await run(new Date(Date.parse(ON_DEC_4) + LEASE_MS).toISOString());
    await settle();
    expect(await textsFor(t.ada)).toEqual(['is due tomorrow']);
    expect(emailedTo(t.ada)).toHaveLength(1);
  });

  test('completed while a stopped worker held it after the notification: the email is not sent', async () => {
    const t = await team();
    await setPrefs(t.ada, { inApp: true, email: true });
    const c = await card(t, '2026-12-05', [t.ada]);
    stopAtUpdate(3);
    await run(ON_DEC_4);
    jest.restoreAllMocks();
    await Card.updateOne({ _id: c._id }, { list: t.done._id });
    await run(new Date(Date.parse(ON_DEC_4) + LEASE_MS).toISOString());
    await settle();
    expect(outbox).toEqual([]);
    expect(await reminderOf(c, t.ada)).toMatchObject({ status: 'sent', reason: 'completed' });
  });

  test('stopped after claiming the email step: that email is lost, never sent twice (at most once)', async () => {
    const t = await team();
    await setPrefs(t.ada, { inApp: true, email: true });
    const c = await card(t, '2026-12-05', [t.ada]);
    // Fails the read just before the handover, after "sent" was written.
    const find = Notification.findById.bind(Notification);
    jest.spyOn(Notification, 'findById').mockImplementationOnce(() => Promise.reject(new Error('the process stopped')));
    expect(await run(ON_DEC_4)).toMatchObject({ failed: 1 });
    Notification.findById.mockImplementation(find);
    for (const minutes of [3, 10, 60]) await run(new Date(Date.parse(ON_DEC_4) + minutes * 60_000).toISOString());
    await settle();
    expect(outbox).toEqual([]);
    expect(await textsFor(t.ada)).toEqual(['is due tomorrow']);
    expect(await reminderOf(c, t.ada)).toMatchObject({ status: 'sent' });
  });

  test('a write of the notification that fails is tried again after the lease, up to the limit; then it waits for the day to end', async () => {
    const t = await team();
    const c = await card(t, '2026-12-05', [t.ada]);
    jest.spyOn(Notification, 'create').mockRejectedValue(new Error('disk full'));
    for (let i = 0; i <= MAX_ATTEMPTS; i += 1) await run(new Date(Date.parse(ON_DEC_4) + i * LEASE_MS).toISOString());
    expect(await reminderOf(c, t.ada)).toMatchObject({ status: 'notified', attempts: MAX_ATTEMPTS });
    expect(errors.mock.calls.flat().filter((line) => /^Due-date reminder [a-f0-9]{24} failed \(attempt \d of 5\): disk full$/.test(line))).toHaveLength(MAX_ATTEMPTS);
    expect(await run('2026-12-05T09:00:00Z')).toMatchObject({ expired: 1 });
    expect(await DueReminder.findOne({ card: c._id, daysBefore: 1 }).lean()).toMatchObject({ status: 'expired', reason: 'day-passed' });
    expect(await notes({ card: c._id, text: 'is due tomorrow' })).toEqual([]);
  });

  test('a write that fails once is sent on the retry', async () => {
    const t = await team();
    await card(t, '2026-12-05', [t.ada]);
    jest.spyOn(Notification, 'create').mockRejectedValueOnce(new Error('connection reset'));
    expect(await run(ON_DEC_4)).toMatchObject({ failed: 1 });
    expect(await run(new Date(Date.parse(ON_DEC_4) + LEASE_MS).toISOString())).toMatchObject({ sent: 1 });
    expect(await textsFor(t.ada)).toEqual(['is due tomorrow']);
  });

  test('left unfinished until its day ended: expired, never sent late', async () => {
    const t = await team();
    await setPrefs(t.ada, { inApp: true, email: true });
    const c = await card(t, '2026-12-05', [t.ada]);
    stopAtUpdate(1);
    await run('2026-12-04T23:59:00Z');
    jest.restoreAllMocks();
    await Notification.deleteMany({}); // what it wrote, to show nothing new is written
    expect(await run('2026-12-05T00:30:00Z')).toMatchObject({ expired: 1, sent: 0 }); // before 08:00
    expect(await reminderOf(c, t.ada)).toMatchObject({ status: 'expired', dueDate: '2026-12-05', daysBefore: 1 });
    await run('2026-12-05T09:00:00Z');
    await settle();
    expect(await textsFor(t.ada)).toEqual(['is due today']);
    expect(outbox.map((m) => m.subject)).toEqual([expect.stringMatching(/is due today on SyncSpace$/)]);
  });
});

describe('time zones and date boundaries', () => {
  test('Asia/Kolkata (UTC+5:30): the local day and hour decide', async () => {
    const t = await team();
    await card(t, '2026-12-05', [t.ada]);
    const config = { ...UTC, timeZone: 'Asia/Kolkata' };
    const kolkata = (iso) => runDueReminders({ config, clock: at(iso) });
    expect(await kolkata('2026-12-04T02:29:00Z')).toMatchObject({ today: '2026-12-04', created: 0 }); // 07:59 IST
    expect(await kolkata('2026-12-04T02:30:00Z')).toMatchObject({ today: '2026-12-04', created: 1 }); // 08:00 IST
    expect(await kolkata('2026-12-04T19:00:00Z')).toMatchObject({ today: '2026-12-05', created: 0 }); // 00:30 IST on Dec 5
    expect(await kolkata('2026-12-05T02:30:00Z')).toMatchObject({ today: '2026-12-05', created: 1 });
    expect(await textsFor(t.ada)).toEqual(['is due tomorrow', 'is due today']);
  });

  test('the same instant is a different day in different zones', async () => {
    const t = await team();
    await card(t, '2026-12-05', [t.ada]);
    // 09:00 UTC on Dec 4 is 01:00 on Dec 4 in Los Angeles (before the hour) and 23:00 on Dec 4 at UTC+14.
    expect(await runDueReminders({ config: { ...UTC, timeZone: 'America/Los_Angeles' }, clock: at(ON_DEC_4) })).toMatchObject({ today: '2026-12-04', created: 0 });
    expect(await runDueReminders({ config: { ...UTC, timeZone: 'Pacific/Kiritimati' }, clock: at(ON_DEC_4) })).toMatchObject({ today: '2026-12-04', created: 1 });
    expect(await runDueReminders({ config: { ...UTC, timeZone: 'Pacific/Kiritimati' }, clock: at('2026-12-04T10:00:00Z') })).toMatchObject({ today: '2026-12-05' });
  });

  test('daylight saving changes in New York: 08:00 local either side', async () => {
    const t = await team();
    await card(t, '2026-03-09', [t.ada]); // US clocks go forward on Mar 8, 2026
    await card(t, '2026-11-02', [t.bo]); // and back on Nov 1, 2026
    const config = { ...UTC, timeZone: 'America/New_York' };
    const ny = (iso) => runDueReminders({ config, clock: at(iso) });
    expect(await ny('2026-03-08T11:59:00Z')).toMatchObject({ created: 0 }); // 07:59 EDT
    expect(await ny('2026-03-08T12:00:00Z')).toMatchObject({ created: 1 }); // 08:00 EDT
    expect(await ny('2026-11-01T12:59:00Z')).toMatchObject({ created: 0 }); // 07:59 EST
    expect(await ny('2026-11-01T13:00:00Z')).toMatchObject({ created: 1 }); // 08:00 EST
    expect(await textsFor(t.ada)).toEqual(['is due tomorrow']);
    expect(await textsFor(t.bo)).toEqual(['is due tomorrow']);
  });

  test('across month, year and leap-day boundaries', async () => {
    const t = await team();
    await card(t, '2027-01-02', [t.ada]);
    await card(t, '2028-03-01', [t.bo]);
    await run('2026-12-30T09:00:00Z');
    await run('2028-02-27T09:00:00Z'); // 2028 has Feb 29, so Mar 1 is 3 days away
    expect(await textsFor(t.ada)).toEqual(['is due in 3 days']);
    expect(await textsFor(t.bo)).toEqual(['is due in 3 days']);
  });
});

// ---------------------------------------------------------------------------------------------
// Phase 18.1: a worker A pauses at one exact point (its lease runs out), worker B takes over and
// finishes, then A carries on with what it had. Every point between two writes is covered.
describe('interleavings: a worker paused at each step while another takes over', () => {
  // A's clock can be moved while A is paused.
  const workerA = (startIso) => {
    let nowIso = startIso;
    return { clock: () => new Date(nowIso), set: (iso) => { nowIso = iso; } };
  };
  const plus = (iso, ms) => new Date(Date.parse(iso) + ms).toISOString();
  // After the nth call of model.method by anyone, runs `during` before handing the result back.
  const pauseAfter = (model, method, nth, during) => {
    const original = model[method].bind(model);
    let calls = 0;
    jest.spyOn(model, method).mockImplementation((...args) => {
      calls += 1;
      const here = calls === nth;
      const after = async (result) => { if (here) await during(); return result; };
      const query = original(...args);
      return { lean: () => query.lean().then(after), then: (ok, ko) => Promise.resolve(query).then(after).then(ok, ko) };
    });
  };
  const runB = (iso) => run(iso, { worker: 'B' });
  async function setup() {
    const t = await team();
    await setPrefs(t.ada, { inApp: true, email: true });
    const c = await card(t, '2026-12-05', [t.ada]);
    return { t, c };
  }
  const expectOnce = async (t) => {
    await settle();
    expect(await textsFor(t.ada)).toEqual(['is due tomorrow']);
    expect(emailedTo(t.ada)).toHaveLength(1);
  };

  test('paused right after claiming: B reclaims the expired lease (a new token, attempt 2) and finishes; A changes nothing', async () => {
    const { t, c } = await setup();
    let leaseOfA;
    pauseAfter(DueReminder, 'findOneAndUpdate', 1, async () => {
      leaseOfA = (await reminderOf(c, t.ada)).lease;
      expect(await runB(plus(ON_DEC_4, LEASE_MS))).toMatchObject({ sent: 1 });
    });
    expect(await run(ON_DEC_4, { worker: 'A' })).toMatchObject({ lost: 1, sent: 0 });
    const record = await reminderOf(c, t.ada);
    expect(record).toMatchObject({ status: 'sent', attempts: 2, lease: null });
    expect(leaseOfA).toMatch(/^A:/);
    await expectOnce(t);
  });

  test('paused right after "notified", before writing: B writes, announces and emails; A\'s lease check fails', async () => {
    const { t } = await setup();
    pauseAfter(DueReminder, 'updateOne', 1, () => runB(plus(ON_DEC_4, LEASE_MS)));
    expect(await run(ON_DEC_4, { worker: 'A' })).toMatchObject({ lost: 1 });
    await expectOnce(t);
  });

  test('paused after renewing its lease, card still open: B writes and emails; A\'s write is a duplicate, A sends nothing', async () => {
    const { t } = await setup();
    // A renewed at 09:00 (its clock), so B may take over from 09:02.
    pauseAfter(DueReminder, 'updateOne', 2, () => runB(plus(ON_DEC_4, LEASE_MS)));
    expect(await run(ON_DEC_4, { worker: 'A' })).toMatchObject({ lost: 1 });
    await expectOnce(t);
  });

  test('paused after renewing its lease, card completed meanwhile: B ends it without a notification; the one A then writes is removed unseen', async () => {
    const { t, c } = await setup();
    pauseAfter(DueReminder, 'updateOne', 2, async () => {
      await Card.updateOne({ _id: c._id }, { list: t.done._id });
      await runB(plus(ON_DEC_4, LEASE_MS));
    });
    expect(await run(ON_DEC_4, { worker: 'A' })).toMatchObject({ lost: 1 });
    await settle();
    expect(await notes()).toEqual([]);
    expect(outbox).toEqual([]);
    expect(await reminderOf(c, t.ada)).toMatchObject({ status: 'sent', reason: 'completed' });
  });

  test('paused after writing, before announcing: B finds it written and does not announce; A still announces it, once; one email', async () => {
    const { t } = await setup();
    const write = Notification.create.bind(Notification);
    jest.spyOn(Notification, 'create').mockImplementationOnce(async (...args) => { const made = await write(...args); await runB(plus(ON_DEC_4, LEASE_MS)); return made; });
    expect(await run(ON_DEC_4, { worker: 'A' })).toMatchObject({ lost: 1 });
    await expectOnce(t);
  });

  test('paused before the email step, card completed meanwhile: neither hands over an email', async () => {
    const { t, c } = await setup();
    // A's third check (before the email) has read the card as open when B takes over.
    pauseAfter(User, 'findById', 2, async () => {
      await Card.updateOne({ _id: c._id }, { list: t.done._id });
      await runB(plus(ON_DEC_4, LEASE_MS));
    });
    expect(await run(ON_DEC_4, { worker: 'A' })).toMatchObject({ lost: 1 });
    await settle();
    expect(outbox).toEqual([]);
    expect(await textsFor(t.ada)).toEqual(['is due tomorrow']); // written before the change
  });

  test('midnight while A holds a pending reminder: B\'s run leaves it to A; A finds its day over and ends it; only the new day\'s reminder is sent', async () => {
    const { t, c } = await setup();
    const a = workerA('2026-12-04T23:59:30Z');
    let ofB;
    pauseAfter(DueReminder, 'findOneAndUpdate', 1, async () => {
      ofB = await runB('2026-12-05T00:00:30Z');
      a.set('2026-12-05T00:00:40Z');
    });
    const ofA = await runDueReminders({ config: UTC, clock: a.clock, worker: 'A' });
    expect(ofB).toMatchObject({ today: '2026-12-05', expired: 0, created: 0 }); // before 08:00 on Dec 5
    expect(ofA).toMatchObject({ skipped: 1 });
    expect(await DueReminder.findOne({ card: c._id, daysBefore: 1 }).lean()).toMatchObject({ status: 'expired', reason: 'day-passed' });
    expect(await notes()).toEqual([]);
    await run('2026-12-05T09:00:00Z');
    await settle();
    expect(await textsFor(t.ada)).toEqual(['is due today']);
  });

  test('midnight between "notified" and the write: A sees the day is over and writes nothing', async () => {
    const { t, c } = await setup();
    const a = workerA('2026-12-04T23:59:59Z');
    pauseAfter(DueReminder, 'updateOne', 1, async () => { a.set('2026-12-05T00:00:05Z'); });
    expect(await runDueReminders({ config: UTC, clock: a.clock, worker: 'A' })).toMatchObject({ expired: 1 });
    await settle();
    expect(await notes()).toEqual([]);
    expect(outbox).toEqual([]);
    expect(await reminderOf(c, t.ada)).toMatchObject({ status: 'expired', reason: 'day-passed' });
  });

  test('a slow worker renews its lease before writing: B cannot take over at the first lease\'s end', async () => {
    const { t } = await setup();
    const a = workerA(ON_DEC_4);
    // A's checks take almost a whole lease; A renews at 09:01:59, so it holds the reminder until 09:03:59.
    pauseAfter(DueReminder, 'findOneAndUpdate', 1, async () => { a.set(plus(ON_DEC_4, LEASE_MS - 1000)); });
    pauseAfter(DueReminder, 'updateOne', 2, async () => {
      expect(await runB(plus(ON_DEC_4, LEASE_MS))).toMatchObject({ sent: 0, lost: 0 });
    });
    expect(await runDueReminders({ config: UTC, clock: a.clock, worker: 'A' })).toMatchObject({ sent: 1, lost: 0 });
    await expectOnce(t);
  });

  test('a live lease is never taken: B, one millisecond before A\'s lease ends, gets nothing', async () => {
    const { t } = await setup();
    pauseAfter(DueReminder, 'findOneAndUpdate', 1, async () => {
      expect(await runB(plus(ON_DEC_4, LEASE_MS - 1))).toMatchObject({ sent: 0, lost: 0, failed: 0 });
    });
    expect(await run(ON_DEC_4, { worker: 'A' })).toMatchObject({ sent: 1 });
    await expectOnce(t);
  });
});

describe('email failures while a reminder is processed', () => {
  const inProduction = async (fetchImpl, body) => {
    const saved = { NODE_ENV: process.env.NODE_ENV, RESEND_API_KEY: process.env.RESEND_API_KEY, EMAIL_FROM: process.env.EMAIL_FROM };
    Object.assign(process.env, { NODE_ENV: 'production', RESEND_API_KEY: 're_test_key_not_real', EMAIL_FROM: 'SyncSpace <no-reply@syncspace.example>' });
    try {
      const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(fetchImpl);
      await body(fetch);
    } finally {
      for (const [name, value] of Object.entries(saved)) process.env[name] = value;
    }
  };

  test('Resend timing out: the in-app reminder stands, the reminder is "sent" (handed over), the failure is logged, nothing is retried', async () => {
    const t = await team();
    await setPrefs(t.ada, { inApp: true, email: true });
    const c = await card(t, '2026-12-05', [t.ada]);
    await inProduction(async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); }, async (fetch) => {
      expect(await run(ON_DEC_4)).toMatchObject({ sent: 1, failed: 0 });
      for (let i = 0; i < 3; i += 1) await settle();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(errors.mock.calls.flat().join('\n')).toMatch(/^Email ".*is due tomorrow on SyncSpace" to a\*\*\*@team3\.dev failed: Resend could not be reached \(TimeoutError\)\.$/m);
      expect(await textsFor(t.ada)).toEqual(['is due tomorrow']);
      expect(await reminderOf(c, t.ada)).toMatchObject({ status: 'sent', reason: null });
      await run('2026-12-04T12:00:00Z');
      for (let i = 0; i < 3; i += 1) await settle();
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  });
});
