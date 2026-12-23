import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, Membership, User } from '../../src/models/index.js';
import { PRESENCE_BURST } from '../../src/realtime/presence.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { outbox } from '../../src/services/email/emailService.js';
import { useTestDatabase } from '../setup/database.js';
import {
  CLIENT_URL, PASSWORD, SECRET, connected, createBoard, join, pause, person, signIn, startRealtimeServer, tokenLike, workspaceOf,
} from './helpers.js';

// Presence (Phase 4a), in the frontend's contract: `presence:update` with
// { userId, tabId, boardId, cardId, location } per open tab, `left: true` when a tab is gone, and
// `hello: true` asking for everyone else's entry (client/src/services/realtime/presence.js).
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

const P = 'presence:update';
const TAB = expect.stringMatching(/^tab_[0-9a-f-]{36}$/);
const ONLINE = { boardId: null, cardId: null, location: 'Online' };

let passwordHash;
let rt;
beforeAll(async () => { passwordHash = await hashPassword('correct-horse-battery-9'); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  outbox.length = 0;
  rt = await startRealtimeServer();
});
afterEach(async () => {
  await rt.stop();
  jest.restoreAllMocks();
});

// Every presence event a socket receives, in order.
function record(client) {
  const events = [];
  client.on(P, (payload) => events.push(payload));
  return events;
}
// Waits for `check` to hold, and fails the test when it never does. Every use waits for something
// that must happen. It used to give up silently after 3 s, so a rare stall in one test worker
// surfaced later as a confusing order mismatch ("reconnecting is a new tab", Phase 21). Measured:
// the presence event a test waits for arrives in about 30 ms alone and 50-115 ms with the full
// suite running beside it; 10 s is far above that and well inside the 30 s test timeout.
async function until(check, ms = 10_000) {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start >= ms) throw new Error(`Timed out after ${ms} ms waiting for: ${check.toString().replace(/\s+/g, ' ').slice(0, 160)}`);
    await pause(20);
  }
}
const quiet = async (events, ms = 500) => { await pause(ms); return events; };
const room = (workspace) => `workspace:${workspace._id ?? workspace}`;
const inRoom = async (name) => (await rt.realtime.io.in(name).fetchSockets()).map((s) => s.id);
const id = (user) => String(user._id);
const http = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
});

async function team() {
  const [owner, member, viewer, stranger, newcomer] = await Promise.all([
    person('Tirth', 1, passwordHash), person('Mimansa', 3, passwordHash), person('Priyanka', 4, passwordHash),
    person('Aadarsh', 2, passwordHash), person('Manish', 5, passwordHash),
  ]);
  const workspace = await workspaceOf(owner, 'team-3', [[member, 'member'], [viewer, 'viewer']]);
  const elsewhere = await workspaceOf(stranger, 'elsewhere');
  const tokens = {
    owner: await signIn(owner), member: await signIn(member), viewer: await signIn(viewer),
    stranger: await signIn(stranger), newcomer: await signIn(newcomer),
  };
  const board = await createBoard(tokens.owner, 'Sprint');
  const docs = await createBoard(tokens.owner, 'Docs');
  const theirs = await createBoard(tokens.stranger, 'Theirs');
  const listOf = async (b) => (await http(tokens.owner).get(`/api/boards/${b.id}`)).body.data.lists[0].id;
  const addCard = async (b, title) => (await http(tokens.owner).post(`/api/boards/${b.id}/cards`)
    .send({ listId: await listOf(b), title, position: 1, clientMutationId: `m_${title}` }).expect(201)).body.data.card;
  const card = await addCard(board, 'Presence');
  const docsCard = await addCard(docs, 'Elsewhere');
  return { owner, member, viewer, stranger, newcomer, workspace, elsewhere, tokens, board, docs, theirs, card, docsCard };
}

// A connected tab that has said hello (as the client does once it is live), with what it receives.
async function online(token, { workspace, ...place } = {}) {
  const client = await connected(rt.connect({ token }));
  const seen = record(client);
  client.emit(P, { hello: true, ...ONLINE, ...place });
  if (workspace) await until(async () => (await inRoom(room(workspace))).includes(client.id));
  else await pause(400);
  return { client, seen };
}

describe('entries', () => {
  test('a place reaches the other tabs of the workspace, with who, which tab and the text set by the server', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await connected(rt.connect({ token: t.tokens.owner }));
    const ownerSeen = record(owner);
    // Everything here except the board and card is made up, and ignored.
    owner.emit(P, { hello: true, userId: id(t.member), tabId: 'tab_forged', boardId: t.board.id, cardId: t.card.id, location: '<b>Hacked</b>' });
    await until(() => member.seen.length >= 1 && ownerSeen.length >= 1);

    expect(await quiet(member.seen)).toEqual([{ userId: id(t.owner), tabId: TAB, boardId: t.board.id, cardId: t.card.id, location: `Viewing ${t.card.id}` }]);
    expect(member.seen[0].tabId).not.toBe('tab_forged');
    // The snapshot: everyone else, and never this tab's own entry.
    expect(ownerSeen).toEqual([{ userId: id(t.member), tabId: TAB, ...ONLINE }]);
    // The hello itself is answered by the server, not passed on for every tab to answer.
    expect(member.seen[0]).not.toHaveProperty('hello');
  });

  test('a board without a card reads "On <board name>"', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    await online(t.tokens.owner, { workspace: t.workspace, boardId: t.board.id, cardId: null, location: 'whatever' });
    await until(() => member.seen.length >= 1);
    expect(member.seen).toEqual([{ userId: id(t.owner), tabId: TAB, boardId: t.board.id, cardId: null, location: 'On Sprint' }]);
  });

  test('a board or card that does not check out is shown as Online, or without the card', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace, boardId: t.docs.id });
    await until(() => member.seen.length >= 1); // its first entry, before counting from zero
    const onSprint = { boardId: t.board.id, cardId: null, location: 'On Sprint' };
    const cases = [
      [{ boardId: 'not-an-id' }, ONLINE],
      [{ boardId: t.theirs.id }, ONLINE], // another workspace's board
      [{ boardId: '0123456789abcdef01234567' }, ONLINE], // no such board
      [{ boardId: 42, cardId: t.card.id }, ONLINE],
      [{ cardId: t.card.id }, ONLINE], // a card without its board
      [{ boardId: t.board.id, cardId: 'TND-99999' }, onSprint], // no such card
      [{ boardId: t.board.id, cardId: t.docsCard.id }, onSprint], // a card on another board
      [{ boardId: t.board.id, cardId: ['TND-1'] }, onSprint],
    ];
    for (const [sent, expected] of cases) {
      member.seen.length = 0;
      // Somewhere else first, so the case is always a change and is always sent.
      owner.client.emit(P, { boardId: t.docs.id, cardId: t.docsCard.id });
      owner.client.emit(P, sent);
      await until(() => member.seen.length >= 2);
      expect(member.seen[1]).toEqual({ userId: id(t.owner), tabId: TAB, ...expected });
    }
  });

  test('a Viewer whose board is not shared with them is shown as Online, even on that board', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    await online(t.tokens.viewer, { workspace: t.workspace, boardId: t.board.id, cardId: t.card.id });
    await until(() => member.seen.length >= 1);
    expect(await quiet(member.seen)).toEqual([{ userId: id(t.viewer), tabId: TAB, ...ONLINE }]);
  });

  test('board places reach only people who may open that board; the others see Online', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const viewer = await online(t.tokens.viewer, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace, boardId: t.board.id });
    const fromOwner = () => member.seen.filter((e) => e.userId === id(t.owner));
    await until(() => fromOwner().length >= 1 && viewer.seen.length >= 2);
    const { tabId } = fromOwner()[0];
    expect(fromOwner()).toEqual([{ userId: id(t.owner), tabId, boardId: t.board.id, cardId: null, location: 'On Sprint' }]);
    expect(viewer.seen.at(-1)).toEqual({ userId: id(t.owner), tabId, ...ONLINE });
    expect(JSON.stringify(viewer.seen)).not.toMatch(/Sprint|TND-/);

    // Shared with the Viewer: from now on they see it, by the rule of GET /api/boards/:id.
    await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
    owner.client.emit(P, { boardId: t.board.id, cardId: t.card.id });
    await until(() => viewer.seen.length >= 3);
    expect(viewer.seen.at(-1)).toEqual({ userId: id(t.owner), tabId, boardId: t.board.id, cardId: t.card.id, location: `Viewing ${t.card.id}` });
  });

  test('the hello snapshot follows the same rule as live updates', async () => {
    const t = await team();
    await online(t.tokens.owner, { workspace: t.workspace, boardId: t.board.id, cardId: t.card.id });
    await online(t.tokens.member, { workspace: t.workspace, boardId: t.docs.id });
    const viewer = await online(t.tokens.viewer, { workspace: t.workspace });
    await until(() => viewer.seen.length >= 2);
    expect(await quiet(viewer.seen)).toEqual(expect.arrayContaining([
      { userId: id(t.owner), tabId: TAB, ...ONLINE },
      { userId: id(t.member), tabId: TAB, ...ONLINE },
    ]));
    expect(viewer.seen).toHaveLength(2);

    await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
    const second = await online(t.tokens.viewer, { workspace: t.workspace });
    await until(() => second.seen.length >= 3);
    const owner = second.seen.find((e) => e.userId === id(t.owner));
    const member = second.seen.find((e) => e.userId === id(t.member));
    expect(owner).toEqual({ userId: id(t.owner), tabId: TAB, boardId: t.board.id, cardId: t.card.id, location: `Viewing ${t.card.id}` });
    expect(member).toEqual({ userId: id(t.member), tabId: TAB, ...ONLINE }); // Docs is still not shared
  });

  test('nobody outside the workspace receives anything, and a person without a workspace is shown to nobody', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const stranger = await online(t.tokens.stranger, { workspace: t.elsewhere });
    const newcomer = await online(t.tokens.newcomer);
    await online(t.tokens.owner, { workspace: t.workspace, boardId: t.board.id });
    await until(() => member.seen.length >= 1);

    expect(await quiet(member.seen)).toEqual([expect.objectContaining({ userId: id(t.owner) })]);
    expect(stranger.seen).toEqual([]);
    expect(newcomer.seen).toEqual([]);
    expect(await inRoom(room(t.workspace))).not.toContain(newcomer.client.id);
    expect(await inRoom(room(t.workspace))).not.toContain(stranger.client.id);
    expect(await inRoom(room(t.elsewhere))).toEqual([stranger.client.id]);
  });

  test('an active workspace without a membership in it shows the person to nobody', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    // Only possible by a direct change; the API never sets it without a membership.
    await User.updateOne({ _id: t.newcomer._id }, { activeWorkspace: t.workspace._id });
    const newcomer = await online(t.tokens.newcomer);
    expect(await quiet(member.seen)).toEqual([]);
    expect(newcomer.seen).toEqual([]);
    expect(await inRoom(room(t.workspace))).toEqual([member.client.id]);
  });

  test('a tab is in its workspace room only once it has sent a valid update', async () => {
    const t = await team();
    const client = await connected(rt.connect({ token: t.tokens.owner }));
    await pause(200);
    expect(await inRoom(room(t.workspace))).toEqual([]);
    client.emit(P, { ...ONLINE });
    await until(async () => (await inRoom(room(t.workspace))).length === 1);
    expect(await inRoom(room(t.workspace))).toEqual([client.id]);
  });
});

describe('tabs', () => {
  test("one person's tabs are separate entries, and closing one says only that tab has left", async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const first = await online(t.tokens.owner, { workspace: t.workspace, boardId: t.board.id });
    // Each tab's updates keep their order; two tabs' updates need not, so one at a time here.
    await until(() => member.seen.length >= 1);
    const second = await online(t.tokens.owner, { workspace: t.workspace });
    await until(() => member.seen.length >= 2);
    const [a, b] = member.seen;
    expect(a.userId).toBe(id(t.owner));
    expect(b.userId).toBe(id(t.owner));
    expect(a.tabId).not.toBe(b.tabId);
    // The person's other tab is told too, as in the mock; the client leaves out its own user.
    expect(first.seen.at(-1)).toEqual(b);

    first.client.disconnect();
    await until(() => member.seen.length >= 3);
    expect(await quiet(member.seen)).toHaveLength(3);
    expect(member.seen[2]).toEqual({ userId: id(t.owner), tabId: a.tabId, ...ONLINE, left: true });
    expect(second.seen.at(-1)).toEqual({ userId: id(t.owner), tabId: a.tabId, ...ONLINE, left: true });

    // Still online through the other tab.
    const later = await online(t.tokens.viewer, { workspace: t.workspace });
    await until(() => later.seen.length >= 2);
    expect((await quiet(later.seen)).filter((e) => e.userId === id(t.owner))).toEqual([{ ...b }]);
  });

  test('the last tab closing says it has left, once, and leaves nothing behind', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace, boardId: t.board.id });
    await until(() => member.seen.length >= 1);
    const { tabId } = member.seen[0];

    // The page closing (pagehide) sends left; then the connection ends.
    owner.client.emit(P, { left: true, userId: id(t.member), tabId: member.seen[0].tabId });
    await until(() => member.seen.length >= 2);
    expect(await quiet(owner.seen, 300)).toEqual([expect.objectContaining({ userId: id(t.member) })]); // not its own left
    owner.client.disconnect();
    expect(await quiet(member.seen)).toEqual([member.seen[0], { userId: id(t.owner), tabId, ...ONLINE, left: true }]);
    expect(await inRoom(room(t.workspace))).toEqual([member.client.id]);
  });

  test('a connection lost without a goodbye still says the tab has left', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace });
    await until(() => member.seen.length >= 1);
    const server = (await rt.realtime.io.fetchSockets()).find((s) => s.id === owner.client.id);
    server.disconnect(true); // as on a ping timeout, token expiry or logout
    await until(() => member.seen.length >= 2);
    expect(member.seen[1]).toEqual({ userId: id(t.owner), tabId: member.seen[0].tabId, ...ONLINE, left: true });
  });

  test("a forged left for someone else's tab removes nothing", async () => {
    const t = await team();
    const owner = await online(t.tokens.owner, { workspace: t.workspace });
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const viewer = await online(t.tokens.viewer, { workspace: t.workspace });
    await until(() => owner.seen.length >= 2);
    const memberTab = owner.seen[0].tabId;
    // A left always ends the sender's own entry, whatever tab id it names.
    viewer.client.emit(P, { left: true, userId: id(t.member), tabId: memberTab });
    await until(() => owner.seen.length >= 3);
    expect(owner.seen[2]).toEqual({ userId: id(t.viewer), tabId: TAB, ...ONLINE, left: true });
    expect(owner.seen[2].tabId).not.toBe(memberTab);
    expect(await inRoom(room(t.workspace))).toEqual(expect.arrayContaining([owner.client.id, member.client.id]));
  });

  test('reconnecting is a new tab, never a duplicate', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const before = await online(t.tokens.owner, { workspace: t.workspace });
    // online() returns once the tab is in the workspace room, while its entry may still be on its
    // way (the recipients are checked first). Leaving before then is a different case, tested
    // below; here the member has seen the tab before it goes.
    await until(() => member.seen.length >= 1);
    before.client.disconnect();
    await until(() => member.seen.length >= 2);
    await online(t.tokens.owner, { workspace: t.workspace });
    await until(() => member.seen.length >= 3);
    const [shown, left, again] = member.seen;
    expect(left).toEqual({ ...shown, left: true });
    expect(again.tabId).not.toBe(shown.tabId);

    const fresh = await online(t.tokens.viewer, { workspace: t.workspace });
    await until(() => fresh.seen.length >= 2);
    expect((await quiet(fresh.seen)).filter((e) => e.userId === id(t.owner))).toEqual([again]);
  });
});

describe('a tab that leaves while it is being announced (Phase 21)', () => {
  test('its entry is never sent after it left, others get only its left, and nothing stays behind', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    // Hold the owner's announcement in its recipient check, as a busy database would.
    const find = Membership.find.bind(Membership);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    jest.spyOn(Membership, 'find').mockImplementationOnce((...args) => { const query = find(...args); return held.then(() => query); });
    const owner = await online(t.tokens.owner, { workspace: t.workspace });
    owner.client.disconnect();
    await pause(200);
    release();
    await until(() => member.seen.length >= 1);
    const seen = await quiet(member.seen);
    expect(seen).toEqual([{ userId: id(t.owner), tabId: TAB, ...ONLINE, left: true }]);
    // A tab that joins now sees nobody from the owner.
    const fresh = await online(t.tokens.viewer, { workspace: t.workspace });
    expect((await quiet(fresh.seen)).filter((e) => e.userId === id(t.owner))).toEqual([]);
  });
});

describe('updates', () => {
  test('switching places replaces the entry, in the order sent, even when an earlier check is slow', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace });
    await until(() => member.seen.length >= 1);
    const exists = Card.exists.bind(Card);
    jest.spyOn(Card, 'exists').mockImplementationOnce(async (...args) => { await pause(400); return exists(...args); });

    owner.client.emit(P, { boardId: t.board.id, cardId: t.card.id }); // slow
    owner.client.emit(P, { boardId: t.docs.id });
    owner.client.emit(P, { ...ONLINE });
    await until(() => member.seen.length >= 4);
    expect((await quiet(member.seen)).slice(1).map((e) => e.location)).toEqual([`Viewing ${t.card.id}`, 'On Docs', 'Online']);
  });

  test('a tab that closes while its place is being checked is never shown again', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace });
    await until(() => member.seen.length >= 1);
    const exists = Card.exists.bind(Card);
    jest.spyOn(Card, 'exists').mockImplementationOnce(async (...args) => { await pause(400); return exists(...args); });
    owner.client.emit(P, { boardId: t.board.id, cardId: t.card.id });
    await pause(100);
    owner.client.disconnect();
    expect(await quiet(member.seen, 900)).toEqual([member.seen[0], { ...member.seen[0], left: true }]);
    const later = await online(t.tokens.viewer, { workspace: t.workspace });
    expect((await quiet(later.seen)).filter((e) => e.userId === id(t.owner))).toEqual([]);
  });

  test('a tab that closes while its board place is being sent sends nothing after its left', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace });
    await until(() => member.seen.length >= 1);
    // Board.findById is where the recipients' access to the board is read.
    const findById = Board.findById.bind(Board);
    jest.spyOn(Board, 'findById').mockImplementationOnce((...args) => pause(400).then(() => findById(...args)));
    owner.client.emit(P, { boardId: t.board.id });
    await pause(150);
    owner.client.disconnect();
    expect(await quiet(member.seen, 900)).toEqual([member.seen[0], { ...member.seen[0], left: true }]);
  });

  test('an update that changes nothing is not sent again; hello is still answered', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace, boardId: t.board.id });
    await until(() => member.seen.length >= 1 && owner.seen.length >= 1);
    owner.client.emit(P, { boardId: t.board.id, location: 'different text, same place' });
    owner.client.emit(P, { boardId: t.board.id, hello: true });
    await until(() => owner.seen.length >= 2);
    expect(await quiet(member.seen)).toHaveLength(1);
    expect(owner.seen[1]).toEqual(owner.seen[0]); // the snapshot again
  });

  test(`over ${PRESENCE_BURST} updates at once are dropped, and the limit refills`, async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await connected(rt.connect({ token: t.tokens.owner }));
    // Every update is a change, so each one that is accepted is sent.
    for (let i = 0; i < 60; i += 1) owner.emit(P, i % 2 ? { boardId: t.board.id } : { ...ONLINE });
    await until(() => member.seen.length >= PRESENCE_BURST, 5000);
    const accepted = (await quiet(member.seen, 800)).length;
    expect(accepted).toBeGreaterThanOrEqual(PRESENCE_BURST);
    expect(accepted).toBeLessThanOrEqual(PRESENCE_BURST + 1);

    await pause(1000);
    owner.emit(P, { boardId: t.docs.id });
    await until(() => member.seen.length > accepted);
    expect(member.seen.at(-1).location).toBe('On Docs');
  });

  test('malformed updates are ignored and the connection stays up', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await connected(rt.connect({ token: t.tokens.owner }));
    for (const payload of ['hello', null, [1, 2], 5, undefined, true]) owner.emit(P, payload);
    await quiet(member.seen);
    expect(member.seen).toEqual([]);
    expect(await inRoom(room(t.workspace))).toEqual([member.client.id]);
    owner.emit(P, { ...ONLINE });
    await until(() => member.seen.length >= 1);
    expect(owner.connected).toBe(true);
  });

  test('a failed lookup is logged, sends nothing, and later updates still work', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await connected(rt.connect({ token: t.tokens.owner }));
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(User, 'findById').mockRejectedValueOnce(new Error('database unavailable'));
    owner.emit(P, { boardId: t.board.id });
    owner.emit(P, { boardId: t.docs.id });
    await until(() => member.seen.length >= 1);
    expect(await quiet(member.seen)).toEqual([expect.objectContaining({ location: 'On Docs' })]);
    expect(logged).toHaveBeenCalledWith('Could not update presence: database unavailable');
  });

  test('someone finishing onboarding is shown in their new workspace from their next update', async () => {
    const t = await team();
    const newcomer = await online(t.tokens.newcomer);
    expect(newcomer.seen).toEqual([]);
    await http(t.tokens.newcomer).post('/api/workspaces').send({ name: 'Side project', slug: 'side-project' }).expect(201);
    const side = (await User.findById(t.newcomer._id)).activeWorkspace;
    newcomer.client.emit(P, { ...ONLINE });
    await until(async () => (await inRoom(room(side))).length === 1);
    expect(await inRoom(room(side))).toEqual([newcomer.client.id]);
    expect(await inRoom(room(t.workspace))).not.toContain(newcomer.client.id);
  });

  test('when the active workspace changes, the tab leaves the old one at its next update', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const stranger = await online(t.tokens.stranger, { workspace: t.elsewhere });
    const owner = await online(t.tokens.owner, { workspace: t.workspace });
    await until(() => member.seen.length >= 1);
    // No API switches workspaces today; a direct change stands in for one.
    await Membership.create({ user: t.owner._id, workspace: t.elsewhere._id, role: 'member' });
    await User.updateOne({ _id: t.owner._id }, { activeWorkspace: t.elsewhere._id });
    owner.client.emit(P, { ...ONLINE });
    await until(() => member.seen.length >= 2 && stranger.seen.length >= 1);
    expect(member.seen[1]).toEqual({ ...member.seen[0], left: true });
    expect(stranger.seen).toEqual([{ userId: id(t.owner), tabId: member.seen[0].tabId, ...ONLINE }]);
    expect(await inRoom(room(t.workspace))).toEqual([member.client.id]);
    expect((await inRoom(room(t.elsewhere))).sort()).toEqual([owner.client.id, stranger.client.id].sort());
  });
});

describe('separation', () => {
  test('presence never travels through board rooms, and board events never through the workspace room', async () => {
    const t = await team();
    // In the board room, but never said hello: no presence.
    const watcher = await connected(rt.connect({ token: t.tokens.member }));
    const watched = record(watcher);
    await join(watcher, { boardId: t.board.id });
    // In the workspace room only (the board is not shared with this Viewer): no board events.
    const viewer = await online(t.tokens.viewer, { workspace: t.workspace });
    const viewerEvents = [];
    viewer.client.onAny((name) => viewerEvents.push(name));

    await online(t.tokens.owner, { workspace: t.workspace, boardId: t.board.id });
    await http(t.tokens.owner).post(`/api/boards/${t.board.id}/cards`)
      .send({ listId: (await http(t.tokens.owner).get(`/api/boards/${t.board.id}`)).body.data.lists[0].id, title: 'Live', position: 2, clientMutationId: 'm_live' })
      .expect(201);
    await quiet(watched, 700);
    expect(watched).toEqual([]);
    expect(viewerEvents).toEqual([P]);
  });

  test('a new server starts with nobody online', async () => {
    const t = await team();
    await online(t.tokens.owner, { workspace: t.workspace, boardId: t.board.id });
    await rt.stop();
    rt = await startRealtimeServer();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    expect(await quiet(member.seen)).toEqual([]);
    expect(await inRoom(room(t.workspace))).toEqual([member.client.id]);
  });
});

// ---------- Phase 4b: every send re-checks its recipients, and every way out cleans up ----------

const from = (seen, user) => seen.filter((e) => e.userId === id(user));
const leftOf = (seen) => seen.filter((e) => e.left);
const unixNow = () => Math.floor(Date.now() / 1000);
// A sign-in with its refresh cookie, so it can be logged out.
async function login(user) {
  const response = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);
  const cookie = response.headers['set-cookie'].find((c) => c.startsWith('syncspace_refresh=')).split(';')[0];
  return { token: response.body.data.accessToken, cookie };
}
const removeMember = (t, user) => Membership.deleteOne({ user: user._id, workspace: t.workspace._id });

describe('recipients are checked when sending', () => {
  test('a member removed since joining receives no update, with or without a board, and is taken out', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const viewer = await online(t.tokens.viewer, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace });
    await until(() => from(member.seen, t.owner).length >= 1 && from(viewer.seen, t.owner).length >= 1);
    const before = member.seen.length;

    await removeMember(t, t.member);
    owner.client.emit(P, { boardId: t.board.id, cardId: t.card.id }); // was: a reduced entry for them
    await until(() => from(viewer.seen, t.owner).length >= 2);
    owner.client.emit(P, { ...ONLINE }); // was: the room, unchecked
    await until(() => from(viewer.seen, t.owner).length >= 3);

    expect((await quiet(member.seen)).slice(before)).toEqual([]);
    expect(await inRoom(room(t.workspace))).not.toContain(member.client.id);
    // Everyone still in the workspace is told the removed member has left.
    expect(leftOf(from(viewer.seen, t.member))).toEqual([{ userId: id(t.member), tabId: TAB, ...ONLINE, left: true }]);
  });

  test('a recipient whose active workspace is now another one receives nothing from this one', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace });
    await until(() => member.seen.length >= 1);
    // Still in this workspace's room; no API does this, so a direct change stands in.
    await Membership.create({ user: t.member._id, workspace: t.elsewhere._id, role: 'member' });
    await User.updateOne({ _id: t.member._id }, { activeWorkspace: t.elsewhere._id });
    owner.client.emit(P, { boardId: t.board.id });
    expect(await quiet(member.seen, 700)).toHaveLength(1);
    expect(await inRoom(room(t.workspace))).toEqual([owner.client.id]);
  });

  test('left goes only to people who are still members', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const viewer = await online(t.tokens.viewer, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace });
    await until(() => from(member.seen, t.owner).length >= 1 && from(viewer.seen, t.owner).length >= 1);
    await removeMember(t, t.member);
    owner.client.disconnect();
    await until(() => leftOf(from(viewer.seen, t.owner)).length >= 1);
    expect(leftOf(await quiet(member.seen))).toEqual([]);
    expect(leftOf(from(viewer.seen, t.owner))).toHaveLength(1);
  });

  test('a removed member asking for a snapshot gets nothing, and is taken out', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace, boardId: t.board.id });
    await until(() => member.seen.length >= 1 && owner.seen.length >= 1);
    const before = member.seen.length;
    await removeMember(t, t.member);
    member.client.emit(P, { hello: true, ...ONLINE });
    await until(() => owner.seen.length >= 2);
    expect((await quiet(member.seen)).slice(before)).toEqual([]);
    expect(owner.seen[1]).toEqual({ userId: id(t.member), tabId: TAB, ...ONLINE, left: true });
    expect(await inRoom(room(t.workspace))).toEqual([owner.client.id]);
  });

  test('a snapshot leaves out people who are no longer members, and takes them out for everyone', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    await online(t.tokens.viewer, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace });
    await until(() => owner.seen.length >= 2 && from(member.seen, t.owner).length >= 1);
    await removeMember(t, t.viewer);
    // The same place again: nothing to announce, so only the snapshot looks at the viewer.
    owner.seen.length = 0;
    owner.client.emit(P, { hello: true, ...ONLINE });
    await until(() => owner.seen.length >= 2);
    const snapshot = await quiet(owner.seen);
    expect(from(snapshot, t.viewer).filter((e) => !e.left)).toEqual([]);
    expect(from(snapshot, t.member)).toEqual([{ userId: id(t.member), tabId: TAB, ...ONLINE }]);
    expect(leftOf(from(member.seen, t.viewer))).toHaveLength(1);
  });

  test('a board unshared since the last update is no longer shown: live, and in snapshots', async () => {
    const t = await team();
    await Board.updateOne({ _id: t.board.id }, { viewers: [t.viewer._id] });
    const viewer = await online(t.tokens.viewer, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace, boardId: t.board.id });
    await until(() => viewer.seen.length >= 1);
    expect(viewer.seen[0]).toEqual(expect.objectContaining({ boardId: t.board.id, location: 'On Sprint' }));

    await Board.updateOne({ _id: t.board.id }, { viewers: [] });
    viewer.seen.length = 0;
    owner.client.emit(P, { boardId: t.board.id, cardId: t.card.id });
    await until(() => viewer.seen.length >= 1);
    const second = await online(t.tokens.viewer, { workspace: t.workspace });
    await until(() => from(second.seen, t.owner).length >= 1);

    const received = [...from(await quiet(viewer.seen), t.owner), ...from(second.seen, t.owner)];
    expect(received).toEqual([{ userId: id(t.owner), tabId: TAB, ...ONLINE }, { userId: id(t.owner), tabId: TAB, ...ONLINE }]);
    // Nothing about the board in any field.
    const text = JSON.stringify(received);
    for (const secret of [t.board.id, t.card.id, 'Sprint', 'Viewing', 'TND-']) expect(text).not.toContain(secret);
  });
});

describe('ways out', () => {
  test("token expiry ends only that tab's presence", async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const shown = () => from(member.seen, t.owner).filter((e) => !e.left);
    const expiring = await online(tokenLike(t.tokens.owner, { exp: unixNow() + 4 }), { workspace: t.workspace });
    await until(() => shown().length >= 1);
    await online(t.tokens.owner, { workspace: t.workspace, boardId: t.board.id });
    await until(() => shown().length >= 2);
    const [short, lasting] = shown();
    expect(leftOf(member.seen)).toEqual([]); // both shown before the first one expires

    await until(() => leftOf(member.seen).length >= 1, 7000);
    expect(leftOf(await quiet(member.seen))).toEqual([{ ...short, left: true }]);
    expect(expiring.client.connected).toBe(false);
    const later = await online(t.tokens.member, { workspace: t.workspace });
    await until(() => later.seen.length >= 2);
    expect(from(await quiet(later.seen), t.owner)).toEqual([lasting]);
  });

  test('logging out ends every tab of that sign-in, once each, and no other sign-in', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const laptop = await login(t.owner);
    const phone = await login(t.owner);
    // One at a time, so the entries arrive in this order (different tabs' entries need not).
    await online(laptop.token, { workspace: t.workspace });
    await until(() => from(member.seen, t.owner).length >= 1);
    await online(laptop.token, { workspace: t.workspace, boardId: t.board.id });
    await until(() => from(member.seen, t.owner).length >= 2);
    const phoneTab = await online(phone.token, { workspace: t.workspace, boardId: t.docs.id });
    await until(() => from(member.seen, t.owner).length >= 3);
    const [a, b, c] = from(member.seen, t.owner);

    await request(app).post('/api/auth/logout').set('Origin', CLIENT_URL).set('Cookie', laptop.cookie).expect(200);
    await until(() => leftOf(member.seen).length >= 2);
    expect(leftOf(await quiet(member.seen, 800)).map((e) => e.tabId).sort()).toEqual([a.tabId, b.tabId].sort());
    expect(phoneTab.client.connected).toBe(true);
    expect((await inRoom(room(t.workspace))).sort()).toEqual([member.client.id, phoneTab.client.id].sort());
    const later = await online(t.tokens.viewer, { workspace: t.workspace });
    await until(() => later.seen.length >= 2);
    expect(from(await quiet(later.seen), t.owner)).toEqual([expect.objectContaining({ tabId: c.tabId })]);
  });

  test('a tab that said left and is then logged out is reported once', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const laptop = await login(t.owner);
    const tab = await online(laptop.token, { workspace: t.workspace });
    await until(() => member.seen.length >= 1);
    tab.client.emit(P, { left: true });
    await until(() => leftOf(member.seen).length >= 1);
    await request(app).post('/api/auth/logout').set('Origin', CLIENT_URL).set('Cookie', laptop.cookie).expect(200);
    await until(() => !tab.client.connected);
    expect(leftOf(await quiet(member.seen))).toHaveLength(1);
  });

  test('a password reset ends every tab of every sign-in, once each, leaving nothing behind', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const laptop = await login(t.owner);
    const phone = await login(t.owner);
    await online(laptop.token, { workspace: t.workspace });
    await online(laptop.token, { workspace: t.workspace, boardId: t.board.id });
    await online(phone.token, { workspace: t.workspace, boardId: t.docs.id, cardId: t.docsCard.id });
    await until(() => from(member.seen, t.owner).length >= 3);
    const tabs = from(member.seen, t.owner).map((e) => e.tabId).sort();

    await request(app).post('/api/auth/forgot').send({ email: t.owner.email }).expect(200);
    await until(() => outbox.some((m) => m.to === t.owner.email));
    const link = outbox.find((m) => m.to === t.owner.email).text.match(/\/reset\/([\w-]+)/)[1];
    await request(app).post('/api/auth/reset').send({ token: link, password: 'a-brand-new-password-7' }).expect(200);
    await until(() => leftOf(member.seen).length >= 3);
    expect(leftOf(await quiet(member.seen, 800)).map((e) => e.tabId).sort()).toEqual(tabs);
    expect(await inRoom(room(t.workspace))).toEqual([member.client.id]);
    const later = await online(t.tokens.viewer, { workspace: t.workspace });
    expect(from(await quiet(later.seen), t.owner)).toEqual([]);
  });
});

describe('workspace changes', () => {
  test('the old workspace gets only the left; the new place goes only to the new workspace', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const stranger = await online(t.tokens.stranger, { workspace: t.elsewhere });
    const owner = await online(t.tokens.owner, { workspace: t.workspace });
    await until(() => member.seen.length >= 1);
    await Membership.create({ user: t.owner._id, workspace: t.elsewhere._id, role: 'member' });
    await User.updateOne({ _id: t.owner._id }, { activeWorkspace: t.elsewhere._id });
    owner.client.emit(P, { boardId: t.theirs.id }); // a board of the new workspace
    await until(() => member.seen.length >= 2 && stranger.seen.length >= 1);
    expect(await quiet(member.seen)).toEqual([member.seen[0], { ...member.seen[0], left: true }]);
    expect(stranger.seen).toEqual([{ userId: id(t.owner), tabId: member.seen[0].tabId, boardId: t.theirs.id, cardId: null, location: 'On Theirs' }]);
  });

  test("an update naming another workspace's board does not move the tab there", async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const stranger = await online(t.tokens.stranger, { workspace: t.elsewhere });
    const owner = await online(t.tokens.owner, { workspace: t.workspace, boardId: t.board.id });
    await until(() => member.seen.length >= 1);
    owner.client.emit(P, { boardId: t.theirs.id, cardId: 'TND-1' });
    await until(() => member.seen.length >= 2);
    expect(member.seen[1]).toEqual({ userId: id(t.owner), tabId: member.seen[0].tabId, ...ONLINE });
    expect(await quiet(stranger.seen)).toEqual([]);
    expect(await inRoom(room(t.elsewhere))).toEqual([stranger.client.id]);
    expect(await inRoom(room(t.workspace))).toContain(owner.client.id);
  });

  test('a failed update after a switch leaves the tab receiving nothing from the old workspace', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace });
    await until(() => member.seen.length >= 1 && owner.seen.length >= 1);
    await Membership.create({ user: t.owner._id, workspace: t.elsewhere._id, role: 'member' });
    await User.updateOne({ _id: t.owner._id }, { activeWorkspace: t.elsewhere._id });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(User, 'findById').mockRejectedValueOnce(new Error('database unavailable'));
    owner.client.emit(P, { boardId: t.board.id });
    await pause(300);
    const before = owner.seen.length;
    member.client.emit(P, { boardId: t.board.id }); // the next send re-checks, and takes the tab out
    await until(() => leftOf(member.seen).length >= 1);
    expect((await quiet(owner.seen)).slice(before)).toEqual([]);
    expect(await inRoom(room(t.workspace))).toEqual([member.client.id]);
  });
});

describe('nothing stale', () => {
  test('an Online update still being checked when the tab closes is never sent', async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace, boardId: t.board.id });
    await until(() => member.seen.length >= 1);
    // Membership.find is where the recipients' membership is read.
    const find = Membership.find.bind(Membership);
    jest.spyOn(Membership, 'find').mockImplementationOnce((...args) => pause(400).then(() => find(...args)));
    owner.client.emit(P, { ...ONLINE });
    await pause(150);
    owner.client.disconnect();
    expect(await quiet(member.seen, 900)).toEqual([member.seen[0], { ...member.seen[0], ...ONLINE, left: true }]);
  });

  test("a tab's left and its next place arrive in that order, even when the left is slow to check", async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace });
    await until(() => member.seen.length >= 1);
    const find = Membership.find.bind(Membership);
    jest.spyOn(Membership, 'find').mockImplementationOnce((...args) => pause(400).then(() => find(...args)));
    owner.client.emit(P, { left: true }); // e.g. pagehide, then the page is shown again
    owner.client.emit(P, { boardId: t.docs.id });
    await until(() => member.seen.length >= 3);
    expect((await quiet(member.seen)).slice(1).map((e) => (e.left ? 'left' : e.location))).toEqual(['left', 'On Docs']);
  });

  test("a failure while sending is logged and does not stop the tab's later sends", async () => {
    const t = await team();
    const member = await online(t.tokens.member, { workspace: t.workspace });
    const owner = await online(t.tokens.owner, { workspace: t.workspace });
    await until(() => member.seen.length >= 1);
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(Membership, 'find').mockRejectedValueOnce(new Error('database unavailable'));
    owner.client.emit(P, { boardId: t.board.id });
    owner.client.emit(P, { boardId: t.docs.id });
    await until(() => member.seen.length >= 2);
    expect((await quiet(member.seen)).slice(1)).toEqual([expect.objectContaining({ location: 'On Docs' })]);
    expect(logged).toHaveBeenCalledWith('Could not send presence: database unavailable');
  });
});
