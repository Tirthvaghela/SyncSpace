import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, List, Membership, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { BOARD_TEMPLATES } from '../../src/services/boardTemplates.js';
import { useTestDatabase } from '../setup/database.js';

// POST /api/boards/:id/template: the empty board's "Use sprint template" button. The in-memory
// server is standalone, so failures are undone by hand; boardTransactions.test.js covers the
// transaction path.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(20_000);

const NO_PERMISSION = { success: false, message: "You don't have permission to do that." };
const BOARD_GONE = { success: false, message: 'This board does not exist or was removed.' };
const HIDDEN = { success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) };
let passwordHash;
let errors;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  errors = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

const person = (first, n) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`, passwordHash, color: `var(--user-${n})`, verified: true,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
async function workspaceOf(owner, slug, others = []) {
  const workspace = await Workspace.create({ name: `Space ${slug}`, slug, badge: 'SP', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], ...others]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  return workspace;
}
const auth = (call, token) => (token ? call.set('Authorization', `Bearer ${token}`) : call);
const apply = (token, id, body) => auth(request(app).post(`/api/boards/${id}/template`), token).send(body);

async function team() {
  const [owner, admin, member, viewer] = await Promise.all([person('Tirth', 1), person('Aadarsh', 2), person('Mimansa', 3), person('Priyanka', 4)]);
  const workspace = await workspaceOf(owner, 'team-3', [[admin, 'admin'], [member, 'member'], [viewer, 'viewer']]);
  const tokens = Object.fromEntries(await Promise.all(Object.entries({ owner, admin, member, viewer }).map(async ([k, u]) => [k, await signIn(u)])));
  const board = (await request(app).post('/api/boards').set('Authorization', `Bearer ${tokens.owner}`).send({ name: 'Roadmap', template: 'blank' }).expect(201)).body.data;
  return { owner, admin, member, viewer, workspace, tokens, board };
}
const listsOf = async (id) => (await List.find({ board: id }).sort({ position: 1 })).map((l) => [l.name, l.stage, l.position]);
const boardVersion = async (id) => (await Board.findById(id)).version;
const SPRINT = [['Backlog', null, 1], ['To do', null, 2], ['In progress', 'progress', 3], ['Review', 'review', 4], ['Done', 'done', 5]];

describe('POST /api/boards/:id/template', () => {
  test("replaces an empty board's lists with the template's, raises the version once and answers null", async () => {
    const t = await team();
    expect(await listsOf(t.board.id)).toEqual([['List 1', null, 1], ['List 2', null, 2], ['List 3', null, 3]]);
    const response = await apply(t.tokens.member, t.board.id, { template: 'sprint' });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, message: 'OK', data: null });
    expect(await listsOf(t.board.id)).toEqual(SPRINT);
    expect(await boardVersion(t.board.id)).toBe(2);
    // The board then opens with the new lists, as the frontend refetches it.
    const { body } = await auth(request(app).get(`/api/boards/${t.board.id}`), t.tokens.member).expect(200);
    expect(body.data.lists.map((l) => l.name)).toEqual(BOARD_TEMPLATES.sprint);
  });

  test.each(Object.keys(BOARD_TEMPLATES))('applies the %s template', async (template) => {
    const t = await team();
    await apply(t.tokens.owner, t.board.id, { template }).expect(200);
    expect((await listsOf(t.board.id)).map(([name]) => name)).toEqual(BOARD_TEMPLATES[template]);
  });

  test('owners, admins and members may apply a template; a viewer may not, even on a shared board', async () => {
    const t = await team();
    for (const who of ['owner', 'admin', 'member']) await apply(t.tokens[who], t.board.id, { template: 'bugs' }).expect(200);
    await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
    const response = await apply(t.tokens.viewer, t.board.id, { template: 'sprint' });
    expect(response.status).toBe(403);
    expect(response.body).toEqual(NO_PERMISSION);
    expect((await listsOf(t.board.id)).map(([name]) => name)).toEqual(BOARD_TEMPLATES.bugs);
  });

  test('refuses a board that already has cards with 409, and changes no list or card', async () => {
    const t = await team();
    const [first] = await List.find({ board: t.board.id }).sort({ position: 1 });
    await Card.create({ board: t.board.id, list: first._id, position: 1, title: 'Keep me' });
    const response = await apply(t.tokens.owner, t.board.id, { template: 'sprint' });
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ success: false, message: 'This board already has cards.' });
    expect((await listsOf(t.board.id)).map(([name]) => name)).toEqual(['List 1', 'List 2', 'List 3']);
    expect(await boardVersion(t.board.id)).toBe(2); // raised before the check, never lowered
  });

  test.each([
    [{ template: 'kanban' }, 'Unknown template.'],
    [{ template: 'Sprint' }, 'Unknown template.'],
    [{ template: '__proto__' }, 'Unknown template.'],
    [{ template: ['sprint'] }, 'Unknown template.'],
    [{}, 'Unknown template.'],
    [{ template: 'sprint', lists: ['x'] }, 'Unsupported field: lists.'],
    [['sprint'], 'Check the form and try again.'],
  ])('refuses %j with 400, and changes nothing', async (body, message) => {
    const t = await team();
    const response = await apply(t.tokens.owner, t.board.id, body);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ success: false, message });
    expect((await listsOf(t.board.id)).map(([name]) => name)).toEqual(['List 1', 'List 2', 'List 3']);
  });

  test('refuses a request without a session (401) or from an unverified account (403)', async () => {
    const t = await team();
    expect((await apply(null, t.board.id, { template: 'sprint' })).status).toBe(401);
    await User.updateOne({ _id: t.member._id }, { verified: false });
    const response = await apply(t.tokens.member, t.board.id, { template: 'sprint' });
    expect(response.status).toBe(403);
    expect(response.body.data).toEqual({ unverified: true });
  });

  test("never touches another workspace's board, an unknown one or a malformed id (404)", async () => {
    const t = await team();
    const stranger = await person('Stranger', 6);
    const theirs = await Board.create({ workspace: (await workspaceOf(stranger, 'other'))._id, name: 'Theirs' });
    await List.create({ board: theirs._id, name: 'Theirs 1', position: 1 });
    for (const id of [theirs._id, new mongoose.Types.ObjectId(), 'not-an-id']) {
      const response = await apply(t.tokens.owner, id, { template: 'sprint' });
      expect(response.status).toBe(404);
      expect(response.body).toEqual(BOARD_GONE);
    }
    expect((await listsOf(theirs._id)).map(([name]) => name)).toEqual(['Theirs 1']);
  });

  test('refuses someone removed from the workspace', async () => {
    const t = await team();
    await Membership.deleteOne({ user: t.member._id });
    expect((await apply(t.tokens.member, t.board.id, { template: 'sprint' })).body).toEqual({ success: false, message: 'Join a workspace first.' });
  });

  test('a failure while writing the new lists puts the old lists back exactly and keeps the version', async () => {
    const t = await team();
    const before = await List.find({ board: t.board.id }).sort({ position: 1 }).lean();
    const original = List.insertMany.bind(List);
    jest.spyOn(List, 'insertMany').mockImplementationOnce(async (docs, options) => {
      await original(docs.slice(0, 2), options); // half written, then the connection drops
      throw new Error('connection reset at 10.0.0.5');
    });
    const response = await apply(t.tokens.owner, t.board.id, { template: 'sprint' });
    expect(response.status).toBe(500);
    expect(response.body).toEqual(HIDDEN);
    expect(await List.find({ board: t.board.id }).sort({ position: 1 }).lean()).toEqual(before);
    expect(await boardVersion(t.board.id)).toBe(2); // raised, never lowered
    await apply(t.tokens.owner, t.board.id, { template: 'sprint' }).expect(200);
  });

  test('if the undo itself fails, the original error is still hidden and the failure is logged', async () => {
    const t = await team();
    jest.spyOn(List, 'insertMany').mockRejectedValueOnce(new Error('first failure'));
    jest.spyOn(List.collection, 'insertMany').mockRejectedValueOnce(new Error('second failure'));
    expect((await apply(t.tokens.owner, t.board.id, { template: 'sprint' })).body).toEqual(HIDDEN);
    expect(errors.mock.calls.map((a) => String(a[0]?.message ?? a[0]))).toContain('Could not undo a failed card write: second failure');
  });
});
