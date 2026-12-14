import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { ActivityLog, Board, Card, Membership, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';

// Start and due dates through PATCH /api/cards/:id (the card panel and the Timeline): calendar
// dates or null, and a start never after the due date, also when two changes arrive at once.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(20_000);

const NO_PERMISSION = { success: false, message: "You don't have permission to do that." };
const START_AFTER_DUE = { success: false, message: "The start date can't be after the due date." };
const DUE_BEFORE_START = { success: false, message: "The due date can't be before the start date." };

let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_dates_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

const person = (first, n) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`, passwordHash, color: `var(--user-${n})`, verified: true,
});
async function signIn(user) {
  return (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
}
const auth = (call, token) => (token ? call.set('Authorization', `Bearer ${token}`) : call);
const edit = (token, id, changes, clientMutationId = mid()) => auth(request(app).patch(`/api/cards/${id}`), token).send({ changes, clientMutationId });

async function withCard(dates = {}) {
  const [owner, member, viewer] = await Promise.all([person('Tirth', 1), person('Mimansa', 2), person('Priyanka', 3)]);
  const workspace = await Workspace.create({ name: 'Space', slug: 'team-3', badge: 'SP', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [member, 'member'], [viewer, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const tokens = Object.fromEntries(await Promise.all(Object.entries({ owner, member, viewer }).map(async ([k, u]) => [k, await signIn(u)])));
  const board = (await auth(request(app).post('/api/boards'), tokens.owner).send({ name: 'Sprint', template: 'sprint' }).expect(201)).body.data;
  const { lists } = (await auth(request(app).get(`/api/boards/${board.id}`), tokens.owner).expect(200)).body.data;
  const { card } = (await auth(request(app).post(`/api/boards/${board.id}/cards`), tokens.owner)
    .send({ listId: lists[0].id, title: 'Plan it', position: 1, clientMutationId: mid() }).expect(201)).body.data;
  if (Object.keys(dates).length) await Card.updateOne({ displayId: card.id }, dates);
  return { owner, member, viewer, tokens, board, card };
}
const stored = async (id) => Card.findOne({ displayId: id }).lean();

describe('PATCH /api/cards/:id: start dates', () => {
  test('sets a start date, raises the card and board versions, logs it and answers with the card', async () => {
    const t = await withCard({ dueDate: '2026-12-10' });
    const boardBefore = (await Board.findById(t.board.id)).version;
    const res = await edit(t.tokens.member, t.card.id, { startDate: '2026-12-03' }).expect(200);
    expect(res.body.data.card).toMatchObject({ id: t.card.id, startDate: '2026-12-03', dueDate: '2026-12-10' });
    expect(res.body.data.version).toBe(boardBefore + 1);
    expect(await stored(t.card.id)).toMatchObject({ startDate: '2026-12-03', dueDate: '2026-12-10', version: 2 });
    expect((await ActivityLog.findOne({ cardDisplayId: t.card.id, text: /start date/ })).text).toBe('changed start date none → Dec 3');
  });

  test('changes an existing start date and clears it with null', async () => {
    const t = await withCard({ startDate: '2026-12-01', dueDate: '2026-12-10' });
    await edit(t.tokens.owner, t.card.id, { startDate: '2026-12-05' }).expect(200);
    expect((await stored(t.card.id)).startDate).toBe('2026-12-05');
    const cleared = await edit(t.tokens.owner, t.card.id, { startDate: null }).expect(200);
    expect(cleared.body.data.card.startDate).toBeNull();
    expect(await stored(t.card.id)).toMatchObject({ startDate: null, dueDate: '2026-12-10' });
    expect((await ActivityLog.findOne({ text: 'changed start date Dec 5 → none' }))).not.toBeNull();
  });

  test.each(['2026-13-01', '2026-02-30', '12/05/2026', '2026-12-05T00:00:00.000Z', '2026-1-5', '', 20261205, true, {}])(
    'refuses the start date %j and leaves the card as it was',
    async (value) => {
      const t = await withCard({ startDate: '2026-12-01' });
      const res = await edit(t.tokens.owner, t.card.id, { startDate: value });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ success: false, message: 'The startDate value is not valid.' });
      expect(await stored(t.card.id)).toMatchObject({ startDate: '2026-12-01', version: 1 });
    },
  );

  test('refuses an impossible due date with 400, not a server error', async () => {
    const t = await withCard();
    for (const value of ['2026-13-01', '2026-12-32', '2026-00-10']) {
      const res = await edit(t.tokens.owner, t.card.id, { dueDate: value });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ success: false, message: 'The dueDate value is not valid.' });
    }
    expect((await stored(t.card.id)).version).toBe(1);
  });

  test('refuses a start date after the stored due date; the same day is allowed', async () => {
    const t = await withCard({ dueDate: '2026-12-10' });
    expect((await edit(t.tokens.owner, t.card.id, { startDate: '2026-12-11' })).body).toEqual(START_AFTER_DUE);
    expect(await stored(t.card.id)).toMatchObject({ startDate: null, version: 1 });
    expect(await ActivityLog.countDocuments({ text: /start date/ })).toBe(0);
    await edit(t.tokens.owner, t.card.id, { startDate: '2026-12-10' }).expect(200);
  });

  test('refuses a due date before the stored start date, and clearing either date is always allowed', async () => {
    const t = await withCard({ startDate: '2026-12-05', dueDate: '2026-12-10' });
    expect((await edit(t.tokens.owner, t.card.id, { dueDate: '2026-12-04' })).body).toEqual(DUE_BEFORE_START);
    expect(await stored(t.card.id)).toMatchObject({ dueDate: '2026-12-10', version: 1 });
    await edit(t.tokens.owner, t.card.id, { dueDate: null }).expect(200);
    await edit(t.tokens.owner, t.card.id, { startDate: '2027-01-01' }).expect(200); // no due date to be after
    await edit(t.tokens.owner, t.card.id, { startDate: null }).expect(200);
    expect(await stored(t.card.id)).toMatchObject({ startDate: null, dueDate: null });
  });

  test('checks both dates together when they change together, against the new values', async () => {
    const t = await withCard({ startDate: '2026-12-01', dueDate: '2026-12-03' });
    // A move of the whole range: the new start is after the old due date, which is fine.
    const moved = await edit(t.tokens.owner, t.card.id, { startDate: '2026-12-08', dueDate: '2026-12-12' }).expect(200);
    expect(moved.body.data.card).toMatchObject({ startDate: '2026-12-08', dueDate: '2026-12-12' });
    expect(await ActivityLog.countDocuments({ cardDisplayId: t.card.id, text: { $in: ['changed start date Dec 1 → Dec 8', 'changed due date Dec 3 → Dec 12'] } })).toBe(2);
    expect((await edit(t.tokens.owner, t.card.id, { startDate: '2026-12-20', dueDate: '2026-12-19' })).body).toEqual(START_AFTER_DUE);
    expect(await stored(t.card.id)).toMatchObject({ startDate: '2026-12-08', dueDate: '2026-12-12' });
  });

  test('keeps the dates a change leaves out', async () => {
    const t = await withCard({ startDate: '2026-12-02', dueDate: '2026-12-09' });
    await edit(t.tokens.owner, t.card.id, { title: 'Renamed', priority: 'high' }).expect(200);
    expect(await stored(t.card.id)).toMatchObject({ startDate: '2026-12-02', dueDate: '2026-12-09', title: 'Renamed' });
    await edit(t.tokens.owner, t.card.id, { dueDate: '2026-12-15' }).expect(200);
    expect(await stored(t.card.id)).toMatchObject({ startDate: '2026-12-02', dueDate: '2026-12-15' });
    await edit(t.tokens.owner, t.card.id, { startDate: '2026-12-04' }).expect(200);
    expect(await stored(t.card.id)).toMatchObject({ startDate: '2026-12-04', dueDate: '2026-12-15' });
  });

  test('two changes at the same moment can never leave the start after the due date', async () => {
    for (let round = 0; round < 5; round += 1) {
      const t = await withCard({ startDate: '2026-12-01', dueDate: '2026-12-10' });
      // Each is fine alone; together they would cross.
      const [later, earlier] = await Promise.all([
        edit(t.tokens.owner, t.card.id, { startDate: '2026-12-08' }),
        edit(t.tokens.member, t.card.id, { dueDate: '2026-12-04' }),
      ]);
      const card = await stored(t.card.id);
      expect([later.status, earlier.status].sort()).toEqual([200, 400]);
      expect(card.startDate <= card.dueDate).toBe(true);
      expect(card.version).toBe(2); // exactly one change landed
      await Promise.all([User.deleteMany({}), Workspace.deleteMany({}), Membership.deleteMany({}), Card.deleteMany({}), Board.deleteMany({})]);
    }
  });

  test('a repeat of the same change gets the first answer and changes nothing more; a refused change is not stored as done', async () => {
    const t = await withCard({ dueDate: '2026-12-10' });
    const id = mid();
    const first = await edit(t.tokens.owner, t.card.id, { startDate: '2026-12-03' }, id).expect(200);
    const again = await edit(t.tokens.owner, t.card.id, { startDate: '2026-12-03' }, id).expect(200);
    expect(again.body).toEqual(first.body);
    expect((await stored(t.card.id)).version).toBe(2);
    const refusedId = mid();
    expect((await edit(t.tokens.owner, t.card.id, { startDate: '2026-12-20' }, refusedId)).body).toEqual(START_AFTER_DUE);
    // The same id may be used again once the dates allow it.
    await edit(t.tokens.owner, t.card.id, { dueDate: '2026-12-31' }).expect(200);
    expect((await edit(t.tokens.owner, t.card.id, { startDate: '2026-12-20' }, refusedId)).status).toBe(200);
  });

  test('refuses a Viewer, even of a shared board, and anyone signed out; nothing changes', async () => {
    const t = await withCard({ dueDate: '2026-12-10' });
    await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
    expect((await edit(t.tokens.viewer, t.card.id, { startDate: '2026-12-03' })).body).toEqual(NO_PERMISSION);
    expect((await edit(null, t.card.id, { startDate: '2026-12-03' })).status).toBe(401);
    expect(await stored(t.card.id)).toMatchObject({ startDate: null, version: 1 });
  });
});
