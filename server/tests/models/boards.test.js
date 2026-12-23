import { ActivityLog, Board, Card, Comment, Counter, List, Notification } from '../../src/models/index.js';
import { id, indexes, invalidPaths, useTestDatabase } from '../setup/database.js';

useTestDatabase();

const cardData = (overrides) => ({ board: id(), list: id(), position: 1, title: 'Reconnect: rejoin room, refetch board, replay queue', ...overrides });

describe('Board', () => {
  test('requires a workspace and a name, and starts at version 1 with no viewers', async () => {
    expect(await invalidPaths(new Board({}))).toEqual({ workspace: 'required', name: 'required' });
    const board = new Board({ workspace: id(), name: 'Sprint 4 · Real-time core' });
    expect(board.version).toBe(1);
    expect(board.viewers).toHaveLength(0);
  });

  test('takes calendar dates in order', async () => {
    const board = (startDate, endDate) => new Board({ workspace: id(), name: 'B', startDate, endDate });
    expect(await invalidPaths(board('2026-11-24', '2026-12-05'))).toEqual({});
    expect(await invalidPaths(board('2026-12-05', '2026-11-24'))).toEqual({ endDate: 'user defined' });
    expect(await invalidPaths(board('2026-02-30', null))).toEqual({ startDate: 'user defined' });
    expect(await invalidPaths(board('Nov 24', null))).toEqual({ startDate: 'user defined' });
  });

  test('lists each Viewer once, and finds the boards a Viewer may open', async () => {
    const viewer = id();
    expect(await invalidPaths(new Board({ workspace: id(), name: 'B', viewers: [viewer, viewer] }))).toEqual({ viewers: 'user defined' });
    const workspace = id();
    await Board.create([{ workspace, name: 'Shared', viewers: [viewer] }, { workspace, name: 'Private' }]);
    expect((await Board.find({ workspace, viewers: viewer })).map((b) => b.name)).toEqual(['Shared']);
    expect(await indexes(Board)).toEqual(expect.arrayContaining([expect.objectContaining({ key: { workspace: 1, viewers: 1 } })]));
  });

  test('only accepts whole versions from 1', async () => {
    expect(await invalidPaths(new Board({ workspace: id(), name: 'B', version: 0 }))).toEqual({ version: 'min' });
    expect(await invalidPaths(new Board({ workspace: id(), name: 'B', version: 1.5 }))).toEqual({ version: 'user defined' });
  });
});

describe('List', () => {
  test('requires a board, a name and a position', async () => {
    expect(await invalidPaths(new List({}))).toEqual({ board: 'required', name: 'required', position: 'required' });
    expect(await invalidPaths(new List({ board: id(), name: 'x'.repeat(61), position: Number.NaN }))).toEqual({ name: 'maxlength', position: 'Number' });
    expect(await invalidPaths(new List({ board: id(), name: 'L', position: Infinity }))).toEqual({ position: 'user defined' });
  });

  test('accepts the three stages or none', async () => {
    for (const stage of ['progress', 'review', 'done', null]) expect(await invalidPaths(new List({ board: id(), name: 'L', position: 1, stage }))).toEqual({});
    expect(await invalidPaths(new List({ board: id(), name: 'L', position: 1, stage: 'blocked' }))).toEqual({ stage: 'enum' });
  });

  test('keeps client ids unique, while template lists have none', async () => {
    const board = id();
    await List.create([{ board, name: 'To do', position: 1 }, { board, name: 'Done', position: 2 }]);
    await List.create({ board, name: 'QA', position: 3, clientId: 'list_7b0e' });
    await expect(List.create({ board, name: 'Again', position: 4, clientId: 'list_7b0e' })).rejects.toMatchObject({ code: 11000 });
    expect(await indexes(List)).toEqual(expect.arrayContaining([expect.objectContaining({ key: { board: 1, position: 1 } })]));
  });
});

describe('Card', () => {
  test('requires its references, position and title', async () => {
    expect(await invalidPaths(new Card({}))).toEqual({ board: 'required', list: 'required', position: 'required', title: 'required' });
  });

  test('gets display ids in order, never reusing one', async () => {
    const first = await Card.create(cardData());
    const second = await Card.create(cardData());
    expect([first.displayId, second.displayId]).toEqual(['TND-1', 'TND-2']);
    await second.deleteOne();
    expect((await Card.create(cardData())).displayId).toBe('TND-3');
    first.title = 'Renamed';
    await first.save();
    expect(first.displayId).toBe('TND-1');
  });

  test('never hands out the same display id to cards created at the same time', async () => {
    const cards = await Promise.all(Array.from({ length: 40 }, () => Card.create(cardData())));
    const ids = cards.map((c) => c.displayId);
    expect(new Set(ids).size).toBe(40);
    expect((await Counter.findById('card')).seq).toBe(40);
  });

  test('continues from a counter that was started elsewhere, such as imported cards', async () => {
    await Counter.create({ _id: 'card', seq: 163 });
    expect((await Card.create(cardData())).displayId).toBe('TND-164');
  });

  test('refuses a duplicate or malformed display id', async () => {
    await Card.create(cardData({ displayId: 'TND-142' }));
    await expect(Card.create(cardData({ displayId: 'TND-142' }))).rejects.toMatchObject({ code: 11000 });
    expect(await invalidPaths(new Card(cardData({ displayId: 'ABC-1' })))).toEqual({ displayId: 'regexp' });
  });

  test('validates priority, labels, dates and the checklist like the frontend', async () => {
    expect(new Card(cardData()).priority).toBe('medium');
    expect(await invalidPaths(new Card(cardData({ priority: 'critical' })))).toEqual({ priority: 'enum' });
    expect(await invalidPaths(new Card(cardData({ labels: ['Frontend'] })))).toEqual({ 'labels.0': 'regexp' });
    expect(await invalidPaths(new Card(cardData({ labels: Array.from({ length: 11 }, (_, i) => `l${i}`) })))).toEqual({ labels: 'user defined' });
    expect(await invalidPaths(new Card(cardData({ dueDate: '2026-13-01' })))).toEqual({ dueDate: 'user defined' });
    expect(await invalidPaths(new Card(cardData({ dueDate: null, labels: ['realtime', 'a11y'] })))).toEqual({});
    const checklist = [{ id: 'TND-142-0', text: 'Store board version on the server', done: true }, { id: 'i_1', text: 'Replay queued mutations in order' }];
    expect(await invalidPaths(new Card(cardData({ checklist })))).toEqual({});
    expect(await invalidPaths(new Card(cardData({ checklist: [checklist[0], checklist[0]] })))).toEqual({ checklist: 'user defined' });
    expect(await invalidPaths(new Card(cardData({ checklist: [{ id: 'i_2' }] })))).toEqual({ 'checklist.0.text': 'required' });
  });

  test('lists each assignee once and finds cards by assignee', async () => {
    const person = id();
    expect(await invalidPaths(new Card(cardData({ assignees: [person, person] })))).toEqual({ assignees: 'user defined' });
    await Card.create(cardData({ assignees: [person] }));
    expect(await Card.countDocuments({ assignees: person })).toBe(1);
  });

  test('has its indexes', async () => {
    expect(await indexes(Card)).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: { displayId: 1 }, unique: true }),
      expect.objectContaining({ key: { board: 1, list: 1, position: 1 } }),
      expect.objectContaining({ key: { assignees: 1 } }),
    ]));
  });
});

describe('Comment', () => {
  const data = (overrides) => ({ clientId: 'c_0d8e5b5c-0f6f-4f64-8f64-2f2b2b2b2b2b', card: id(), author: id(), text: '@Priyanka the drop announcement should include the position', ...overrides });

  test('requires its fields', async () => {
    expect(await invalidPaths(new Comment({}))).toEqual({ clientId: 'required', card: 'required', author: 'required', text: 'required' });
    expect(await invalidPaths(new Comment(data({ text: 'x'.repeat(4001) })))).toEqual({ text: 'maxlength' });
  });

  test('keeps client ids unique', async () => {
    await Comment.create(data());
    await expect(Comment.create(data({ card: id() }))).rejects.toMatchObject({ code: 11000 });
  });

  test('reports edits through editedAt', async () => {
    const comment = await Comment.create(data({ reply: true }));
    expect(comment.edited).toBe(false);
    expect(comment.reply).toBe(true);
    comment.editedAt = new Date();
    expect(comment.edited).toBe(true);
  });
});

describe('Notification', () => {
  test('requires a recipient, a known type and text', async () => {
    expect(await invalidPaths(new Notification({}))).toEqual({ recipient: 'required', type: 'required', text: 'required' });
    expect(await invalidPaths(new Notification({ recipient: id(), type: 'reminder', text: 'x' }))).toEqual({ type: 'enum' });
  });

  test('allows reminders without an actor or card, and starts unread', async () => {
    const notification = new Notification({ recipient: id(), type: 'due', text: 'is due in 3 days' });
    expect(await invalidPaths(notification)).toEqual({});
    expect(notification.read).toBe(false);
  });

  test('finds a person\'s unread notifications, newest first', async () => {
    const recipient = id();
    await Notification.create({ recipient, type: 'mention', text: 'mentioned you in', read: true });
    await Notification.create({ recipient, type: 'assignment', text: 'assigned you' });
    await Notification.create({ recipient: id(), type: 'assignment', text: 'assigned you' });
    const unread = await Notification.find({ recipient, read: false }).sort({ createdAt: -1 });
    expect(unread.map((n) => n.type)).toEqual(['assignment']);
    expect(await indexes(Notification)).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: { recipient: 1, read: 1, createdAt: -1 } }),
      expect.objectContaining({ key: { recipient: 1, createdAt: -1 } }),
    ]));
  });
});

describe('ActivityLog', () => {
  test('requires an actor, a board and text, and records when', async () => {
    expect(await invalidPaths(new ActivityLog({}))).toEqual({ actor: 'required', board: 'required', text: 'required' });
    const entry = await ActivityLog.create({ actor: id(), board: id(), text: 'moved TND-142 from To do to In progress' });
    expect(entry.createdAt).toBeInstanceOf(Date);
    expect(entry.updatedAt).toBeUndefined();
  });

  test('has board and card indexes, newest first', async () => {
    expect(await indexes(ActivityLog)).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: { board: 1, createdAt: -1 } }),
      expect.objectContaining({ key: { card: 1, createdAt: -1 } }),
    ]));
  });
});
