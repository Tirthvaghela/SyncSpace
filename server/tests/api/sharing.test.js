import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, List, Membership, MutationRecord, Notification, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { MEMBER_GONE } from '../../src/services/memberService.js';
import { REUSED } from '../../src/services/mutationRecords.js';
import { NOT_A_VIEWER, VIEWER_CHANGED } from '../../src/services/sharingService.js';
import { useTestDatabase } from '../setup/database.js';

// GET, PUT and DELETE /api/boards/:id/viewers[/:userId]: sharing a board with Viewers. The test
// database is a standalone server (sharingTransactions.test.js covers transactions). Races are
// forced with barriers.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(30_000);

const fail = (message) => ({ success: false, message });
const NO_PERMISSION = fail("You don't have permission to do that.");
const BOARD_GONE = fail('This board does not exist or was removed.');

let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_share_${seq}`; };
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
const api = {
  list: (token, boardId) => authed(request(app).get(`/api/boards/${boardId}/viewers`), token),
  share: (token, boardId, userId, clientMutationId = mid()) => authed(request(app).put(`/api/boards/${boardId}/viewers/${userId}`), token).send({ clientMutationId }),
  unshare: (token, boardId, userId, clientMutationId = mid()) => authed(request(app).delete(`/api/boards/${boardId}/viewers/${userId}`), token).send({ clientMutationId }),
  board: (token, boardId) => authed(request(app).get(`/api/boards/${boardId}`), token),
  boards: (token) => authed(request(app).get('/api/boards'), token),
  comments: (token, cardId) => authed(request(app).get(`/api/cards/${cardId}/comments`), token),
  role: (token, userId, role) => authed(request(app).patch(`/api/workspace/members/${userId}`), token).send({ role, clientMutationId: mid() }),
  remove: (token, userId) => authed(request(app).delete(`/api/workspace/members/${userId}`), token).send({ clientMutationId: mid() }),
  inbox: (token) => authed(request(app).get('/api/notifications'), token),
};
const id = (user) => String(user._id);
const send = (call) => call.then((response) => response);
const viewersOf = async (board) => (await Board.findById(board._id)).viewers.map(String);

function pauseNext(target, method) {
  const original = target[method].bind(target);
  let release;
  let arrive;
  const gate = new Promise((resolve) => { release = resolve; });
  const reached = new Promise((resolve) => { arrive = resolve; });
  jest.spyOn(target, method).mockImplementationOnce(async (...args) => { arrive(); await gate; return original(...args); });
  return { reached, release };
}

// Owner, admin, member and two Viewers; two boards (Sprint has a card); another workspace with a
// Viewer and a board of its own.
async function team() {
  const names = ['Tirth', 'Aadarsh', 'Mimansa', 'Vera', 'Victor', 'Olivia', 'Otto'];
  const [owner, admin, member, viewer, viewer2, outsider, outsiderViewer] = await Promise.all(names.map(person));
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [admin, 'admin'], [member, 'member'], [viewer, 'viewer'], [viewer2, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const elsewhere = await Workspace.create({ name: 'Elsewhere', slug: 'elsewhere', badge: 'EL', owner: outsider._id });
  for (const [user, role] of [[outsider, 'owner'], [outsiderViewer, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: elsewhere._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: elsewhere._id });
  }
  const board = await Board.create({ workspace: workspace._id, name: 'Sprint' });
  const other = await Board.create({ workspace: workspace._id, name: 'Roadmap' });
  const theirs = await Board.create({ workspace: elsewhere._id, name: 'Theirs' });
  const list = await List.create({ board: board._id, name: 'To do', position: 1 });
  const card = await Card.create({ board: board._id, list: list._id, position: 1, title: 'Card' });
  const people = { owner, admin, member, viewer, viewer2, outsider, outsiderViewer };
  const tokens = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([key, user]) => [key, await signIn(user)])));
  return { ...people, workspace, board, other, theirs, card, tokens, b: String(board._id) };
}
const memberView = (user) => ({ id: id(user), name: user.name, firstName: user.firstName, initials: user.initials, email: user.email, color: user.color, role: 'viewer' });

// ---------------------------------------------------------------------------------------------

describe('sharing a board', () => {
  test('the owner shares a board with a Viewer: { viewers }, and the Viewer may now open that board, and only that one', async () => {
    const t = await team();
    expect((await api.board(t.tokens.viewer, t.b).expect(403)).body).toEqual(NO_PERMISSION);
    const { body } = await api.share(t.tokens.owner, t.b, id(t.viewer)).expect(200);
    expect(body).toEqual({ success: true, message: 'OK', data: { viewers: [memberView(t.viewer)] } });
    expect(await viewersOf(t.board)).toEqual([id(t.viewer)]);
    const opened = (await api.board(t.tokens.viewer, t.b).expect(200)).body.data;
    expect(opened.cards.map((c) => c.id)).toEqual([t.card.displayId]);
    expect(opened.board.sharedWithGuests).toBe(true);
    await api.comments(t.tokens.viewer, t.card.displayId).expect(200);
    expect((await api.boards(t.tokens.viewer)).body.data.map((b) => b.name)).toEqual(['Sprint']);
    await api.board(t.tokens.viewer, String(t.other._id)).expect(403);
    await api.board(t.tokens.viewer2, t.b).expect(403); // the other Viewer was not given it
    // Everyone else keeps their access, and now sees the board as shared.
    expect((await api.board(t.tokens.member, t.b).expect(200)).body.data.board.sharedWithGuests).toBe(true);
  });

  test('owners and admins manage sharing; members and Viewers may not, nor read the list', async () => {
    const t = await team();
    await api.share(t.tokens.admin, t.b, id(t.viewer)).expect(200);
    expect((await api.list(t.tokens.owner, t.b).expect(200)).body.data).toEqual({ viewers: [memberView(t.viewer)] });
    expect((await api.list(t.tokens.admin, t.b).expect(200)).body.data.viewers).toHaveLength(1);
    expect((await api.share(t.tokens.member, t.b, id(t.viewer2)).expect(403)).body).toEqual(NO_PERMISSION);
    expect((await api.unshare(t.tokens.member, t.b, id(t.viewer)).expect(403)).body).toEqual(NO_PERMISSION);
    expect((await api.list(t.tokens.member, t.b).expect(403)).body).toEqual(NO_PERMISSION);
    // A Viewer, even on a board shared with them.
    expect((await api.list(t.tokens.viewer, t.b).expect(403)).body).toEqual(NO_PERMISSION);
    expect((await api.share(t.tokens.viewer, t.b, id(t.viewer2)).expect(403)).body).toEqual(NO_PERMISSION);
    expect(await viewersOf(t.board)).toEqual([id(t.viewer)]);
  });

  test('only Viewers of the same workspace can be given a board', async () => {
    const t = await team();
    for (const who of ['owner', 'admin', 'member']) expect((await api.share(t.tokens.owner, t.b, id(t[who])).expect(400)).body).toEqual(fail(NOT_A_VIEWER));
    expect((await api.share(t.tokens.owner, t.b, id(t.outsiderViewer)).expect(404)).body).toEqual(fail(MEMBER_GONE));
    expect((await api.share(t.tokens.owner, t.b, 'a'.repeat(24)).expect(404)).body).toEqual(fail(MEMBER_GONE));
    expect((await api.share(t.tokens.owner, t.b, 'not-an-id').expect(404)).body).toEqual(fail(MEMBER_GONE));
    // Another workspace's board, an unknown one, a malformed one: the board's 404.
    expect((await api.share(t.tokens.owner, String(t.theirs._id), id(t.viewer)).expect(404)).body).toEqual(BOARD_GONE);
    expect((await api.share(t.tokens.outsider, t.b, id(t.viewer)).expect(404)).body).toEqual(BOARD_GONE);
    expect((await api.share(t.tokens.owner, 'b'.repeat(24), id(t.viewer)).expect(404)).body).toEqual(BOARD_GONE);
    expect((await api.list(t.tokens.outsider, t.b).expect(404)).body).toEqual(BOARD_GONE);
    expect(await viewersOf(t.board)).toEqual([]);
    expect(await viewersOf(t.theirs)).toEqual([]);
  });

  test('the list shows only people who are still Viewers: one made a member keeps every board anyway', async () => {
    const t = await team();
    await api.share(t.tokens.owner, t.b, id(t.viewer)).expect(200);
    await api.share(t.tokens.owner, t.b, id(t.viewer2)).expect(200);
    await api.role(t.tokens.owner, id(t.viewer), 'member').expect(200);
    expect((await api.list(t.tokens.owner, t.b).expect(200)).body.data).toEqual({ viewers: [memberView(t.viewer2)] });
  });

  test('sharing again changes and tells nothing: no duplicate entry, one notification', async () => {
    const t = await team();
    await api.share(t.tokens.owner, t.b, id(t.viewer)).expect(200);
    expect((await api.share(t.tokens.admin, t.b, id(t.viewer)).expect(200)).body.data).toEqual({ viewers: [memberView(t.viewer)] });
    expect(await viewersOf(t.board)).toEqual([id(t.viewer)]);
    expect(await Notification.countDocuments()).toBe(1);
  });

  test('the Viewer is told "shared <board> with you", about the board, if their preference allows', async () => {
    const t = await team();
    await api.share(t.tokens.owner, t.b, id(t.viewer)).expect(200);
    expect((await api.inbox(t.tokens.viewer)).body.data.map((n) => [n.type, n.actorId, n.boardId, n.text]))
      .toEqual([['role', id(t.owner), t.b, 'shared Sprint with you']]);
    await User.updateOne({ _id: t.viewer2._id }, { 'notificationPreferences.role.inApp': false });
    await api.share(t.tokens.owner, t.b, id(t.viewer2)).expect(200);
    expect(await Notification.countDocuments({ recipient: t.viewer2._id })).toBe(0);
  });

  test('the board itself is untouched: same version, same cards', async () => {
    const t = await team();
    const before = await Board.findById(t.board._id).lean();
    await api.share(t.tokens.owner, t.b, id(t.viewer)).expect(200);
    await api.unshare(t.tokens.owner, t.b, id(t.viewer)).expect(200);
    const after = await Board.findById(t.board._id).lean();
    expect(after.version).toBe(before.version);
    expect(await Card.countDocuments({ board: t.board._id })).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------

describe('revoking', () => {
  test('access ends with the next request: board, cards, comments and the board list', async () => {
    const t = await team();
    await api.share(t.tokens.owner, t.b, id(t.viewer)).expect(200);
    await api.board(t.tokens.viewer, t.b).expect(200);
    const { body } = await api.unshare(t.tokens.admin, t.b, id(t.viewer)).expect(200);
    expect(body.data).toEqual({ viewers: [] });
    expect((await api.board(t.tokens.viewer, t.b).expect(403)).body).toEqual(NO_PERMISSION);
    expect((await api.comments(t.tokens.viewer, t.card.displayId).expect(403)).body).toEqual(NO_PERMISSION);
    expect((await api.boards(t.tokens.viewer)).body.data).toEqual([]);
    // The board and its data stay.
    expect((await api.board(t.tokens.owner, t.b).expect(200)).body.data.cards).toHaveLength(1);
  });

  test('the Viewer is told "removed your access to <board>", about no board, so they can still read it', async () => {
    const t = await team();
    await api.share(t.tokens.owner, t.b, id(t.viewer)).expect(200);
    await api.unshare(t.tokens.owner, t.b, id(t.viewer)).expect(200);
    expect((await api.inbox(t.tokens.viewer)).body.data.map((n) => [n.boardId, n.text]))
      .toEqual([[null, 'removed your access to Sprint']]); // the "shared" one is about a board they may no longer open
  });

  test('revoking a board that was not shared changes and tells nothing', async () => {
    const t = await team();
    expect((await api.unshare(t.tokens.owner, t.b, id(t.viewer)).expect(200)).body.data).toEqual({ viewers: [] });
    expect(await Notification.countDocuments()).toBe(0);
    expect((await api.unshare(t.tokens.owner, t.b, id(t.outsiderViewer)).expect(404)).body).toEqual(fail(MEMBER_GONE));
  });

  test('someone left on a board after leaving the workspace can still be taken off it, without being told', async () => {
    const t = await team();
    await Board.updateOne({ _id: t.board._id }, { viewers: [t.viewer._id] });
    await Membership.deleteOne({ user: t.viewer._id }); // an entry left behind, as written before removals cleaned up
    await api.unshare(t.tokens.owner, t.b, id(t.viewer)).expect(200);
    expect(await viewersOf(t.board)).toEqual([]);
    expect(await Notification.countDocuments()).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------

describe('requests', () => {
  test('bodies, sessions and verification are checked as for every write', async () => {
    const t = await team();
    expect((await authed(request(app).put(`/api/boards/${t.b}/viewers/${id(t.viewer)}`), t.tokens.owner).send({}).expect(400)).body).toEqual(fail('Every change needs a valid clientMutationId.'));
    expect((await authed(request(app).put(`/api/boards/${t.b}/viewers/${id(t.viewer)}`), t.tokens.owner).send({ clientMutationId: mid(), role: 'viewer' }).expect(400)).body).toEqual(fail('Unsupported field: role.'));
    await api.share(null, t.b, id(t.viewer)).expect(401);
    await api.list(null, t.b).expect(401);
    await User.updateOne({ _id: t.admin._id }, { verified: false });
    expect((await api.share(t.tokens.admin, t.b, id(t.viewer)).expect(403)).body.data).toEqual({ unverified: true });
    expect(await viewersOf(t.board)).toEqual([]);
  });

  test('repeats get the first answer and tell nobody again; another body is 409; access is checked again', async () => {
    const t = await team();
    const clientMutationId = mid();
    const first = (await api.share(t.tokens.admin, t.b, id(t.viewer), clientMutationId).expect(200)).body;
    expect((await api.share(t.tokens.admin, t.b, id(t.viewer), clientMutationId).expect(200)).body).toEqual(first);
    expect(await Notification.countDocuments()).toBe(1);
    expect((await api.share(t.tokens.admin, t.b, id(t.viewer2), clientMutationId).expect(409)).body).toEqual(fail(REUSED));
    const revoke = mid();
    await api.unshare(t.tokens.admin, t.b, id(t.viewer), revoke).expect(200);
    expect((await api.unshare(t.tokens.admin, t.b, id(t.viewer), revoke).expect(200)).body.data).toEqual({ viewers: [] });
    await api.role(t.tokens.owner, id(t.admin), 'member').expect(200);
    expect((await api.share(t.tokens.admin, t.b, id(t.viewer), clientMutationId).expect(403)).body).toEqual(NO_PERMISSION);
  });
});

// ---------------------------------------------------------------------------------------------

describe('at the same moment (standalone)', () => {
  test('two shares with the same Viewer: one entry, one notification', async () => {
    const t = await team();
    const first = pauseNext(Board, 'findOneAndUpdate');
    const owner = send(api.share(t.tokens.owner, t.b, id(t.viewer)));
    await first.reached;
    await api.share(t.tokens.admin, t.b, id(t.viewer)).expect(200);
    first.release();
    expect((await owner).body.data).toEqual({ viewers: [memberView(t.viewer)] });
    expect(await viewersOf(t.board)).toEqual([id(t.viewer)]);
    expect(await Notification.countDocuments()).toBe(1);
  });

  test('a share and a revoke racing: each answers what it did, and the board ends as the last write left it', async () => {
    const t = await team();
    const sharing = pauseNext(Board, 'findOneAndUpdate');
    const shared = send(api.share(t.tokens.owner, t.b, id(t.viewer)));
    await sharing.reached;
    expect((await api.unshare(t.tokens.admin, t.b, id(t.viewer)).expect(200)).body.data).toEqual({ viewers: [] }); // nothing to revoke yet
    sharing.release();
    expect((await shared).body.data).toEqual({ viewers: [memberView(t.viewer)] });
    expect(await viewersOf(t.board)).toEqual([id(t.viewer)]);
    await api.unshare(t.tokens.admin, t.b, id(t.viewer)).expect(200);
    expect(await viewersOf(t.board)).toEqual([]);
  });

  test('the Viewer removed from the workspace while a share is under way: the share is undone (409), no entry left behind', async () => {
    const t = await team();
    const sharing = pauseNext(Board, 'findOneAndUpdate');
    const shared = send(api.share(t.tokens.owner, t.b, id(t.viewer)));
    await sharing.reached; // checked "Viewer", about to write the board
    await api.remove(t.tokens.admin, id(t.viewer)).expect(200);
    sharing.release();
    expect((await shared).body).toEqual(fail(VIEWER_CHANGED));
    expect(await viewersOf(t.board)).toEqual([]);
    expect(await Notification.countDocuments({ text: /^shared/ })).toBe(0);
  });

  test('the Viewer made a member while a share is under way: the share is undone (409)', async () => {
    const t = await team();
    const sharing = pauseNext(Board, 'findOneAndUpdate');
    const shared = send(api.share(t.tokens.owner, t.b, id(t.viewer)));
    await sharing.reached;
    await api.role(t.tokens.owner, id(t.viewer), 'member').expect(200);
    sharing.release();
    expect((await shared).body).toEqual(fail(VIEWER_CHANGED));
    expect(await viewersOf(t.board)).toEqual([]);
  });

  test('an admin demoted while sharing: the share is refused and undone', async () => {
    const t = await team();
    const sharing = pauseNext(Membership, 'findOneAndUpdate'); // the share, before it checks its author again
    const shared = send(api.share(t.tokens.admin, t.b, id(t.viewer)));
    await sharing.reached;
    await api.role(t.tokens.owner, id(t.admin), 'member').expect(200);
    sharing.release();
    expect((await shared).body).toEqual(NO_PERMISSION);
    expect(await viewersOf(t.board)).toEqual([]);
    expect(await Notification.countDocuments({ recipient: t.viewer._id })).toBe(0);
  });

  test('a share and a card added at the same moment both stand; the share never touches the board version', async () => {
    const t = await team();
    const before = (await Board.findById(t.board._id)).version;
    const sharing = pauseNext(Board, 'findOneAndUpdate');
    const shared = send(api.share(t.tokens.owner, t.b, id(t.viewer)));
    await sharing.reached;
    await authed(request(app).post(`/api/boards/${t.b}/cards`), t.tokens.member).send({ listId: String((await List.findOne({ board: t.board._id }))._id), title: 'New', position: 2, clientMutationId: mid() }).expect(201);
    sharing.release();
    expect((await shared).status).toBe(200);
    expect((await Board.findById(t.board._id)).version).toBe(before + 1); // the card's only
    expect((await api.board(t.tokens.viewer, t.b).expect(200)).body.data.cards).toHaveLength(2);
  });
});

describe('a failed write leaves nothing behind (standalone: undone by hand)', () => {
  test('a share failing at the end takes the Viewer off again and tells nobody; a retry works', async () => {
    const t = await team();
    const clientMutationId = mid();
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
    await api.share(t.tokens.owner, t.b, id(t.viewer), clientMutationId).expect(500);
    expect(await viewersOf(t.board)).toEqual([]);
    expect(await Notification.countDocuments()).toBe(0);
    await api.share(t.tokens.owner, t.b, id(t.viewer), clientMutationId).expect(200);
    expect(await viewersOf(t.board)).toEqual([id(t.viewer)]);
  });

  test('a revoke failing at the end puts the Viewer back and tells nobody', async () => {
    const t = await team();
    await api.share(t.tokens.owner, t.b, id(t.viewer)).expect(200);
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
    await api.unshare(t.tokens.owner, t.b, id(t.viewer)).expect(500);
    expect(await viewersOf(t.board)).toEqual([id(t.viewer)]);
    expect(await Notification.countDocuments({ text: /^removed/ })).toBe(0);
    await api.board(t.tokens.viewer, t.b).expect(200);
  });
});
