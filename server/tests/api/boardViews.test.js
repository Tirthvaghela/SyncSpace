import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { MAX_SAVED_VIEWS_PER_PERSON, MAX_SHARED_VIEWS_PER_BOARD } from '../../src/models/constants.js';
import { Board, BoardView, Membership, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { NOT_YOUR_VIEW, TOO_MANY_SHARED, TOO_MANY_VIEWS, VIEW_GONE, VIEW_ID_TAKEN } from '../../src/services/boardViewService.js';
import { useTestDatabase } from '../setup/database.js';

// Saved board views: GET, POST /api/boards/:id/views and PATCH, DELETE /api/boards/:id/views/:viewId,
// as the frontend's mock handles them (client/src/mocks/handlers/boards.js).
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(30_000);

const NO_PERMISSION = { success: false, message: "You don't have permission to do that." };
const BOARD_GONE = { success: false, message: 'This board does not exist or was removed.' };
const fails = (message) => ({ success: false, message });

let passwordHash;
let seq = 0;
const vid = () => { seq += 1; return `v_test_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

let colour = 0;
const person = (first) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}${colour}@team3.dev`,
  passwordHash, color: `var(--user-${(colour++ % 8) + 1})`, verified: true,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const authed = (call, token) => (token ? call.set('Authorization', `Bearer ${token}`) : call);
const id = (user) => String(user._id);

// Owner, admin, two members and a Viewer (shared on the board); an outsider elsewhere.
async function team() {
  const [owner, admin, member, other, viewer, outsider] = await Promise.all(['Tirth', 'Aadarsh', 'Mimansa', 'Priyanka', 'Manish', 'Olivia'].map((first) => person(first)));
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [admin, 'admin'], [member, 'member'], [other, 'member'], [viewer, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const elsewhere = await Workspace.create({ name: 'Elsewhere', slug: 'elsewhere', badge: 'EL', owner: outsider._id });
  await Membership.create({ user: outsider._id, workspace: elsewhere._id, role: 'owner' });
  await User.updateOne({ _id: outsider._id }, { activeWorkspace: elsewhere._id });
  const board = await Board.create({ workspace: workspace._id, name: 'Sprint', viewers: [viewer._id] });
  const people = { owner, admin, member, other, viewer, outsider };
  const tokens = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([key, user]) => [key, await signIn(user)])));
  const b = String(board._id);
  const api = {
    list: (who, boardId = b) => authed(request(app).get(`/api/boards/${boardId}/views`), tokens[who]),
    create: (who, body, boardId = b) => authed(request(app).post(`/api/boards/${boardId}/views`), tokens[who]).send({ id: vid(), name: 'Mine', ...body }),
    change: (who, viewId, body) => authed(request(app).patch(`/api/boards/${b}/views/${viewId}`), tokens[who]).send(body),
    remove: (who, viewId) => authed(request(app).delete(`/api/boards/${b}/views/${viewId}`), tokens[who]),
  };
  return { ...people, workspace, board, tokens, api };
}

describe('saved board views', () => {
  test('saves a view with filters; personal views are seen only by their owner, shared by everyone', async () => {
    const t = await team();
    const filters = { users: [id(t.member), id(t.member)], priorities: ['urgent', 'high'], dueThisWeek: true };
    const mine = (await t.api.create('member', { name: '  My urgent cards ', view: 'table', filters }).expect(201)).body.data;
    expect(mine).toEqual({
      id: mine.id, boardId: String(t.board._id), name: 'My urgent cards', shared: false, view: 'table',
      // Each person once, priorities in their usual order.
      filters: { users: [id(t.member)], priorities: ['high', 'urgent'], dueThisWeek: true },
      ownerId: id(t.member), createdAt: expect.any(String),
    });
    const team3 = (await t.api.create('other', { name: 'Review queue', shared: true }).expect(201)).body.data;
    expect([team3.view, team3.filters]).toEqual(['board', { users: [], priorities: [], dueThisWeek: false }]);
    // Shared first, then one's own.
    expect((await t.api.list('member').expect(200)).body.data.map((v) => v.name)).toEqual(['Review queue', 'My urgent cards']);
    expect((await t.api.list('owner').expect(200)).body.data.map((v) => v.name)).toEqual(['Review queue']);
    // A Viewer on the board sees the shared one too.
    expect((await t.api.list('viewer').expect(200)).body.data.map((v) => v.name)).toEqual(['Review queue']);
  });

  test('a Viewer may keep personal views but not share one', async () => {
    const t = await team();
    await t.api.create('viewer', { name: 'Just me' }).expect(201);
    expect((await t.api.create('viewer', { name: 'Everyone', shared: true }).expect(403)).body).toEqual(NO_PERMISSION);
    const own = (await t.api.list('viewer')).body.data[0];
    expect((await t.api.change('viewer', own.id, { shared: true }).expect(403)).body).toEqual(NO_PERMISSION);
  });

  test("an outsider gets the board's 404; signed out is 401; a Viewer not shared on the board is 403", async () => {
    const t = await team();
    expect((await t.api.list('outsider').expect(404)).body).toEqual(BOARD_GONE);
    expect((await t.api.create('outsider', {}).expect(404)).body).toEqual(BOARD_GONE);
    await request(app).get(`/api/boards/${t.board._id}/views`).expect(401);
    await Board.updateOne({ _id: t.board._id }, { viewers: [] });
    expect((await t.api.list('viewer').expect(403)).body).toEqual(NO_PERMISSION);
  });

  test('its owner renames it, changes it and shares it; nobody else may', async () => {
    const t = await team();
    const view = (await t.api.create('member', { name: 'Draft' }).expect(201)).body.data;
    const changed = (await t.api.change('member', view.id, { name: 'Bugs', view: 'calendar', filters: { priorities: ['urgent'] }, shared: true }).expect(200)).body.data;
    expect([changed.name, changed.view, changed.filters, changed.shared]).toEqual(['Bugs', 'calendar', { users: [], priorities: ['urgent'], dueThisWeek: false }, true]);
    expect((await t.api.change('other', view.id, { name: 'Mine now' }).expect(403)).body).toEqual(fails(NOT_YOUR_VIEW));
    // Even an admin may not rename someone else's view.
    expect((await t.api.change('admin', view.id, { name: 'Admin was here' }).expect(403)).body).toEqual(fails(NOT_YOUR_VIEW));
    expect((await BoardView.findOne({ clientId: view.id })).name).toBe('Bugs');
  });

  test("an owner or admin may stop sharing or delete someone else's shared view; a member may not", async () => {
    const t = await team();
    const first = (await t.api.create('member', { name: 'Shared 1', shared: true }).expect(201)).body.data;
    const second = (await t.api.create('member', { name: 'Shared 2', shared: true }).expect(201)).body.data;
    expect((await t.api.change('other', first.id, { shared: false }).expect(403)).body).toEqual(fails(NOT_YOUR_VIEW));
    expect((await t.api.remove('other', first.id).expect(403)).body).toEqual(fails(NOT_YOUR_VIEW));
    expect((await t.api.change('admin', first.id, { shared: false }).expect(200)).body.data.shared).toBe(false);
    // Now personal again: the admin no longer sees it at all.
    expect((await t.api.remove('admin', first.id).expect(404)).body).toEqual(fails(VIEW_GONE));
    expect((await t.api.remove('owner', second.id).expect(200)).body.data).toEqual({ id: second.id });
    expect((await t.api.list('member')).body.data.map((v) => v.name)).toEqual(['Shared 1']);
  });

  test("someone else's personal view is 404, as is an unknown one", async () => {
    const t = await team();
    const view = (await t.api.create('member', { name: 'Private' }).expect(201)).body.data;
    expect((await t.api.change('owner', view.id, { name: 'x' }).expect(404)).body).toEqual(fails(VIEW_GONE));
    expect((await t.api.remove('owner', view.id).expect(404)).body).toEqual(fails(VIEW_GONE));
    expect((await t.api.remove('member', 'v_unknown').expect(404)).body).toEqual(fails(VIEW_GONE));
  });

  test('a repeat of the same request gets the same view; the id used for anything else is a 409', async () => {
    const t = await team();
    const body = { id: vid(), name: 'Once' };
    const first = (await t.api.create('member', body).expect(201)).body.data;
    expect((await t.api.create('member', body).expect(200)).body.data).toEqual(first);
    expect((await t.api.create('other', body).expect(409)).body).toEqual(fails(VIEW_ID_TAKEN));
    expect(await BoardView.countDocuments()).toBe(1);
  });

  test('limits: per person on a board, and shared views per board', async () => {
    const t = await team();
    await BoardView.insertMany(Array.from({ length: MAX_SAVED_VIEWS_PER_PERSON }, (_, i) => ({
      clientId: `v_fill_${i}`, board: t.board._id, workspace: t.workspace._id, owner: t.member._id, name: `View ${i}`,
    })));
    expect((await t.api.create('member', {}).expect(409)).body).toEqual(fails(TOO_MANY_VIEWS));
    await BoardView.insertMany(Array.from({ length: MAX_SHARED_VIEWS_PER_BOARD }, (_, i) => ({
      clientId: `v_shared_${i}`, board: t.board._id, workspace: t.workspace._id, owner: t.admin._id, name: `Shared ${i}`, shared: true,
    })));
    expect((await t.api.create('other', { shared: true }).expect(409)).body).toEqual(fails(TOO_MANY_SHARED));
    const own = (await t.api.create('other', {}).expect(201)).body.data;
    expect((await t.api.change('other', own.id, { shared: true }).expect(409)).body).toEqual(fails(TOO_MANY_SHARED));
  });

  test.each([
    ['no name', { name: '   ' }, 'Name the view, up to 40 characters.'],
    ['a name too long', { name: 'x'.repeat(41) }, 'Name the view, up to 40 characters.'],
    ['an unknown view', { view: 'gantt' }, 'Choose a view: board, table, calendar, timeline or workload.'],
    ['"shared" that is not true or false', { shared: 'yes' }, 'Say whether the view is shared.'],
    ['a person that is not an id', { filters: { users: ['tv'] } }, 'Check the filters and try again.'],
    ['an unknown priority', { filters: { priorities: ['critical'] } }, 'Check the filters and try again.'],
    ['an unknown filter', { filters: { labels: ['api'] } }, 'Check the filters and try again.'],
    ['an unknown field', { colour: 'red' }, 'Unsupported field: colour.'],
    ['a bad id', { id: 'not valid!' }, 'That view id is not valid.'],
  ])('refuses %s', async (_, body, message) => {
    const t = await team();
    expect((await t.api.create('member', body).expect(400)).body).toEqual(fails(message));
  });

  test('a change with nothing in it is refused', async () => {
    const t = await team();
    const view = (await t.api.create('member', {}).expect(201)).body.data;
    expect((await t.api.change('member', view.id, {}).expect(400)).body).toEqual(fails('Nothing to change.'));
  });
});
