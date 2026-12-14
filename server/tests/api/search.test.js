import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Card, Comment, List, Membership, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { SEARCH_CAP } from '../../src/services/searchService.js';
import { signCursor } from '../../src/utils/searchCursor.js';
import { captureLogs } from '../../src/utils/logger.js';
import { CURSOR_EXPIRED } from '../../src/validators/search.js';
import { useTestDatabase } from '../setup/database.js';

// GET /api/search (Phase 19.2 and 19.3): cards and comments of the active workspace that the
// person may open now; never anything else, through results, snippets, cursors or counts.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(60_000);

let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_search_${seq}`; };
const cid = () => { seq += 1; return `c_search_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => { await Promise.all(rateLimitStores.map((store) => store.resetAll())); });
afterEach(() => { jest.restoreAllMocks(); });

const person = (first, n) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
  passwordHash, color: `var(--user-${n})`, verified: true,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const authed = (call, token) => call.set('Authorization', `Bearer ${token}`);
const find = (token, query) => authed(request(app).get('/api/search').query(query), token);
const err = (message) => ({ success: false, message });

const api = {
  board: async (token, name) => (await authed(request(app).post('/api/boards'), token).send({ name, template: 'sprint' }).expect(201)).body.data,
  lists: async (token, boardId) => (await authed(request(app).get(`/api/boards/${boardId}`), token).expect(200)).body.data.lists,
  card: async (token, boardId, listId, title) => (await authed(request(app).post(`/api/boards/${boardId}/cards`), token)
    .send({ listId, title, position: 1, clientMutationId: mid() }).expect(201)).body.data.card,
  edit: (token, cardId, changes) => authed(request(app).patch(`/api/cards/${cardId}`), token).send({ changes, clientMutationId: mid() }),
  comment: async (token, cardId, text) => (await authed(request(app).post(`/api/cards/${cardId}/comments`), token)
    .send({ id: cid(), text, reply: false, clientMutationId: mid() }).expect(200)).body.data.comment,
};

// Tirth owns team-3 with Aadarsh (admin), Mimansa (member), Vera (Viewer, Sprint shared with
// her) and Manish (Viewer, nothing shared). Ada owns another workspace with the same words.
async function team() {
  const [owner, admin, member, vera, manish, ada] = await Promise.all(
    ['Tirth', 'Aadarsh', 'Mimansa', 'Vera', 'Manish', 'Ada'].map((first, i) => person(first, (i % 8) + 1)),
  );
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [admin, 'admin'], [member, 'member'], [vera, 'viewer'], [manish, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const other = await Workspace.create({ name: 'Elsewhere', slug: 'elsewhere', badge: 'EL', owner: ada._id });
  await Membership.create({ user: ada._id, workspace: other._id, role: 'owner' });
  await User.updateOne({ _id: ada._id }, { activeWorkspace: other._id });
  const tokens = Object.fromEntries(await Promise.all(Object.entries({ owner, admin, member, vera, manish, ada }).map(async ([k, u]) => [k, await signIn(u)])));

  const sprint = await api.board(tokens.owner, 'Sprint 14');
  const secret = await api.board(tokens.owner, 'Hiring');
  await Board.updateOne({ _id: sprint.id }, { viewers: [vera._id] });
  const [sprintLists, secretLists] = await Promise.all([api.lists(tokens.owner, sprint.id), api.lists(tokens.owner, secret.id)]);
  const elsewhere = await api.board(tokens.ada, 'Their board');
  const elsewhereLists = await api.lists(tokens.ada, elsewhere.id);
  return {
    owner, admin, member, vera, manish, ada, workspace, other, tokens, sprint, secret, elsewhere,
    todo: sprintLists[0], done: sprintLists.find((l) => l.stage === 'done'), secretTodo: secretLists[0], elsewhereTodo: elsewhereLists[0],
  };
}
const ids = (res, type = 'cards') => res.body.data[type].items.map((i) => i.id);
// A list by the id the API shows: the client's id, or the database id for template lists.
const listFilter = (boardId, id) => ({ board: boardId, ...(/^[a-f0-9]{24}$/.test(id) ? { _id: id } : { clientId: id }) });
const archive = (boardId, id, archived = true) => List.updateOne(listFilter(boardId, id), { archived });

describe('validation', () => {
  test.each([
    [{}, 'Type at least 2 characters to search.'],
    [{ q: 'a' }, 'Type at least 2 characters to search.'],
    [{ q: ' " - ' }, 'Type at least 2 characters to search.'],
    [{ q: 'x'.repeat(101) }, 'Search for at most 100 characters.'],
    [{ q: 'a b c d e f g h i j k' }, 'Search for at most 10 words.'],
    [{ q: 'login', type: 'files' }, 'Choose cards, comments, notes or all.'],
    [{ q: 'login', limit: '0' }, 'Ask for 1 to 20 results.'],
    [{ q: 'login', limit: '21' }, 'Ask for 1 to 20 results.'],
    [{ q: 'login', limit: '5.5' }, 'Ask for 1 to 20 results.'],
    [{ q: 'login', sort: 'recent' }, 'Check the search and try again.'],
    [{ q: 'login', cursor: 'abc' }, CURSOR_EXPIRED],
  ])('%p is 400', async (query, message) => {
    const t = await team();
    const res = await find(t.tokens.member, query);
    expect([res.status, res.body]).toEqual([400, err(message)]);
  });

  test('repeated or nested parameters are refused, so no database operator gets through', async () => {
    const t = await team();
    for (const path of ['/api/search?q=login&q=token', '/api/search?q[$ne]=x', '/api/search?q[$regex]=.*&type=cards']) {
      const res = await authed(request(app).get(path), t.tokens.member);
      expect([res.status, res.body]).toEqual([400, err('Check the search and try again.')]);
    }
  });

  test('signed out is 401; no workspace is 403', async () => {
    await request(app).get('/api/search').query({ q: 'login' }).expect(401);
    const loner = await person('Loner', 1);
    const res = await find(await signIn(loner), { q: 'login' });
    expect([res.status, res.body]).toEqual([403, err('Join a workspace first.')]);
  });
});

describe('cards', () => {
  test('title above description, labels in between; done cards marked; plain-text snippets from the description', async () => {
    const t = await team();
    const inDescription = await api.card(t.tokens.owner, t.sprint.id, t.todo.id, 'Cookie settings');
    await api.edit(t.tokens.owner, inDescription.id, {
      description: '<p>Rotate the <strong>refresh</strong> token family on rejoin. See <a href="https://example.com/refresh-secret">the notes</a>.</p>',
    }).expect(200);
    const inLabel = await api.card(t.tokens.owner, t.sprint.id, t.todo.id, 'Session work');
    await api.edit(t.tokens.owner, inLabel.id, { labels: ['refresh'] }).expect(200);
    const inTitle = await api.card(t.tokens.owner, t.sprint.id, t.done.id, 'Refresh token rotation');

    const res = await find(t.tokens.member, { q: 'refresh', type: 'cards' }).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(ids(res)).toEqual([inTitle.id, inLabel.id, inDescription.id]);
    expect(res.body.data).toEqual({ cards: { items: expect.any(Array), next: null } });
    const [title, label, description] = res.body.data.cards.items;
    expect(title).toEqual({
      id: inTitle.id, title: 'Refresh token rotation', boardId: t.sprint.id, boardName: 'Sprint 14',
      listId: t.done.id, listName: t.done.name, done: true, match: 'title', snippet: null, highlights: [],
    });
    expect(label).toMatchObject({ match: 'labels', done: false, snippet: null });
    expect(description).toMatchObject({ match: 'description', snippet: 'Rotate the refresh token family on rejoin. See the notes.', highlights: [[11, 18]] });
    expect(description.snippet.slice(11, 18)).toBe('refresh');
  });

  test('markup and link addresses are not searchable', async () => {
    const t = await team();
    const c = await api.card(t.tokens.owner, t.sprint.id, t.todo.id, 'Docs');
    await api.edit(t.tokens.owner, c.id, { description: '<p><a href="https://example.com/hiddenpath">link</a> <strong>bold</strong></p>' }).expect(200);
    for (const q of ['href', 'hiddenpath', 'strong']) expect(ids(await find(t.tokens.member, { q, type: 'cards' }))).toEqual([]);
    expect(ids(await find(t.tokens.member, { q: 'bold', type: 'cards' }))).toEqual([c.id]);
  });

  test('cards on an archived list are left out; restoring the list brings them back', async () => {
    const t = await team();
    const c = await api.card(t.tokens.owner, t.sprint.id, t.todo.id, 'Archived feature');
    expect((await archive(t.sprint.id, t.todo.id)).modifiedCount).toBe(1);
    expect(ids(await find(t.tokens.owner, { q: 'archived feature' }))).toEqual([]);
    await archive(t.sprint.id, t.todo.id, false);
    expect(ids(await find(t.tokens.owner, { q: 'archived feature' }))).toEqual([c.id]);
  });

  test('a deleted card is gone at once', async () => {
    const t = await team();
    const c = await api.card(t.tokens.owner, t.sprint.id, t.todo.id, 'Temporary spike');
    await authed(request(app).delete(`/api/cards/${c.id}`), t.tokens.owner).send({ clientMutationId: mid() }).expect(200);
    expect(ids(await find(t.tokens.owner, { q: 'temporary spike' }))).toEqual([]);
  });
});

describe('who sees what', () => {
  async function seeded() {
    const t = await team();
    const shared = await api.card(t.tokens.owner, t.sprint.id, t.todo.id, 'Websocket reconnect');
    const hidden = await api.card(t.tokens.owner, t.secret.id, t.secretTodo.id, 'Websocket salary bands');
    const theirs = await api.card(t.tokens.ada, t.elsewhere.id, t.elsewhereTodo.id, 'Websocket elsewhere');
    const onShared = await api.comment(t.tokens.owner, shared.id, 'websocket drops on wifi');
    const onHidden = await api.comment(t.tokens.owner, hidden.id, 'websocket budget is confidential');
    await api.comment(t.tokens.ada, theirs.id, 'websocket in another workspace');
    return { t, shared, hidden, theirs, onShared, onHidden };
  }

  test('members see every board of their workspace, and nothing of another', async () => {
    const { t, shared, hidden, onShared, onHidden } = await seeded();
    const res = await find(t.tokens.member, { q: 'websocket' }).expect(200);
    expect(ids(res).sort()).toEqual([shared.id, hidden.id].sort());
    expect(ids(res, 'comments').sort()).toEqual([onShared.id, onHidden.id].sort());
    const ada = await find(t.tokens.ada, { q: 'websocket' }).expect(200);
    expect(ids(ada)).toHaveLength(1);
    expect(ada.body.data.comments.items.map((c) => c.snippet)).toEqual(['websocket in another workspace']);
  });

  test('a Viewer sees only boards shared with them, in results, comments and snippets', async () => {
    const { t, shared, onShared } = await seeded();
    const vera = await find(t.tokens.vera, { q: 'websocket' }).expect(200);
    expect(ids(vera)).toEqual([shared.id]);
    expect(ids(vera, 'comments')).toEqual([onShared.id]);
    expect(JSON.stringify(vera.body)).not.toMatch(/salary|confidential|Hiring|elsewhere/);
    const manish = await find(t.tokens.manish, { q: 'websocket' }).expect(200);
    expect(manish.body.data).toEqual({ cards: { items: [], next: null }, comments: { items: [], next: null }, notes: { items: [], next: null } });
  });

  test('sharing revoked: gone from the next search', async () => {
    const { t, shared } = await seeded();
    expect(ids(await find(t.tokens.vera, { q: 'websocket' }))).toEqual([shared.id]);
    await Board.updateOne({ _id: t.sprint.id }, { viewers: [] });
    expect(ids(await find(t.tokens.vera, { q: 'websocket' }))).toEqual([]);
  });

  test('removed from the workspace: 403', async () => {
    const { t } = await seeded();
    await authed(request(app).delete(`/api/workspace/members/${t.member._id}`), t.tokens.owner).send({ clientMutationId: mid() }).expect(200);
    const res = await find(t.tokens.member, { q: 'websocket' });
    expect([res.status, res.body]).toEqual([403, err('Join a workspace first.')]);
  });

  test('another active workspace: only its content', async () => {
    const { t } = await seeded();
    await Membership.create({ user: t.member._id, workspace: t.other._id, role: 'member' });
    await User.updateOne({ _id: t.member._id }, { activeWorkspace: t.other._id });
    const res = await find(t.tokens.member, { q: 'websocket' }).expect(200);
    expect(res.body.data.cards.items.map((c) => c.title)).toEqual(['Websocket elsewhere']);
  });

  test('comments on cards in an archived list, and deleted comments, are left out', async () => {
    const { t, onShared, onHidden } = await seeded();
    expect((await archive(t.secret.id, t.secretTodo.id)).modifiedCount).toBe(1);
    expect(ids(await find(t.tokens.member, { q: 'websocket', type: 'comments' }).expect(200), 'comments')).toEqual([onShared.id]);
    await authed(request(app).delete(`/api/comments/${onShared.id}`), t.tokens.owner).send({ clientMutationId: mid() }).expect(200);
    expect(ids(await find(t.tokens.member, { q: 'websocket', type: 'comments' }).expect(200), 'comments')).toEqual([]);
    expect(onHidden.id).toBeTruthy();
  });

  test('comment results carry their card and board for navigation', async () => {
    const { t, shared, onShared } = await seeded();
    const res = await find(t.tokens.member, { q: 'wifi', type: 'comments' }).expect(200);
    expect(res.body.data.comments.items).toEqual([{
      id: onShared.id, cardId: shared.id, cardTitle: 'Websocket reconnect', boardId: t.sprint.id, boardName: 'Sprint 14',
      authorId: String(t.owner._id), createdAt: onShared.createdAt, edited: false, snippet: 'websocket drops on wifi', highlights: [[19, 23]],
    }]);
  });
});

describe('display ids', () => {
  test('an exact id finds that card when visible, in any letter case; otherwise nothing, never a 404', async () => {
    const t = await team();
    const visible = await api.card(t.tokens.owner, t.sprint.id, t.todo.id, 'First');
    const hidden = await api.card(t.tokens.owner, t.secret.id, t.secretTodo.id, 'Second');
    const mine = await find(t.tokens.vera, { q: visible.id.toLowerCase() }).expect(200);
    expect(mine.body.data.cards.items).toEqual([expect.objectContaining({ id: visible.id, match: 'id', snippet: null })]);
    expect(mine.body.data.comments).toEqual({ items: [], next: null });
    const notMine = await find(t.tokens.vera, { q: hidden.id }).expect(200);
    expect(notMine.body.data.cards).toEqual({ items: [], next: null });
    expect((await find(t.tokens.vera, { q: 'TND-999999' }).expect(200)).body.data.cards.items).toEqual([]);
  });
});

describe('pages and cursors', () => {
  async function many(n, title = 'Pagination item') {
    const t = await team();
    for (let i = 0; i < n; i += 1) await api.card(t.tokens.owner, t.sprint.id, t.todo.id, `${title} ${i}`);
    return t;
  }

  test('pages of 10 cover every result once, then next is null', async () => {
    const t = await many(25);
    const seen = [];
    let cursor;
    for (let page = 0; page < 4; page += 1) {
      const res = await find(t.tokens.member, { q: 'pagination', type: 'cards', limit: '10', ...(cursor && { cursor }) }).expect(200);
      seen.push(...ids(res));
      cursor = res.body.data.cards.next;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
    expect(cursor).toBeNull();
  });

  test(`never more than ${SEARCH_CAP} results of a type`, async () => {
    const t = await many(SEARCH_CAP + 5, 'Capped');
    let total = 0;
    let pages = 0;
    let cursor;
    do {
      const res = await find(t.tokens.member, { q: 'capped', type: 'cards', limit: '20', ...(cursor && { cursor }) }).expect(200);
      total += res.body.data.cards.items.length;
      pages += 1;
      cursor = res.body.data.cards.next;
    } while (cursor);
    expect(total).toBe(SEARCH_CAP);
    expect(pages).toBe(SEARCH_CAP / 20); // the last full page says there is no more: no empty extra page
  }, 180_000);

  test('hidden matches never take page slots: an archived list full of matches leaves full pages and no phantom cursor', async () => {
    const t = await team();
    const visible = [];
    for (let i = 0; i < 3; i += 1) visible.push((await api.card(t.tokens.owner, t.sprint.id, t.done.id, `Telemetry visible ${i}`)).id);
    const hiddenCards = [];
    for (let i = 0; i < 12; i += 1) hiddenCards.push(await api.card(t.tokens.owner, t.sprint.id, t.todo.id, `Telemetry telemetry hidden ${i}`));
    for (const c of hiddenCards.slice(0, 6)) await api.comment(t.tokens.owner, c.id, 'telemetry telemetry hidden note');
    const visibleNote = await api.comment(t.tokens.owner, visible[0], 'telemetry note');
    await archive(t.sprint.id, t.todo.id);
    const cards = await find(t.tokens.member, { q: 'telemetry', type: 'cards', limit: '3' }).expect(200);
    expect([ids(cards).sort(), cards.body.data.cards.next]).toEqual([[...visible].sort(), null]);
    const comments = await find(t.tokens.member, { q: 'telemetry', type: 'comments', limit: '1' }).expect(200);
    expect([ids(comments, 'comments'), comments.body.data.comments.next]).toEqual([[visibleNote.id], null]);
  }, 180_000);

  test('a cursor works only for the same person, workspace, query, type and page size, unedited and unexpired', async () => {
    const t = await many(12);
    const first = await find(t.tokens.member, { q: 'pagination', type: 'cards', limit: '5' }).expect(200);
    const cursor = first.body.data.cards.next;
    await find(t.tokens.member, { q: 'pagination', type: 'cards', limit: '5', cursor }).expect(200);
    const refused = [
      find(t.tokens.admin, { q: 'pagination', type: 'cards', limit: '5', cursor }),
      find(t.tokens.member, { q: 'pagination item', type: 'cards', limit: '5', cursor }),
      find(t.tokens.member, { q: 'pagination', type: 'comments', limit: '5', cursor }),
      find(t.tokens.member, { q: 'pagination', type: 'cards', limit: '6', cursor }),
      find(t.tokens.member, { q: 'pagination', type: 'cards', limit: '5', cursor: `${cursor.split('.')[0]}x.${cursor.split('.')[1]}` }),
      find(t.tokens.member, { q: 'pagination', type: 'cards', limit: '5', cursor: `${cursor}.extra` }),
    ];
    for (const res of await Promise.all(refused)) expect([res.status, res.body]).toEqual([400, err(CURSOR_EXPIRED)]);

    const old = signCursor({
      secret: process.env.JWT_ACCESS_SECRET, binding: [String(t.member._id), String(t.workspace._id), 'pagination', 'cards', '5'],
      payload: { t: 'cards', s: 1, i: 'a'.repeat(24), n: 5 }, now: Date.now() - 16 * 60 * 1000,
    });
    const expired = await find(t.tokens.member, { q: 'pagination', type: 'cards', limit: '5', cursor: old });
    expect([expired.status, expired.body]).toEqual([400, err(CURSOR_EXPIRED)]);

    // After switching workspace, the old workspace's cursor no longer verifies.
    await Membership.create({ user: t.member._id, workspace: t.other._id, role: 'member' });
    await User.updateOne({ _id: t.member._id }, { activeWorkspace: t.other._id });
    const moved = await find(t.tokens.member, { q: 'pagination', type: 'cards', limit: '5', cursor });
    expect([moved.status, moved.body]).toEqual([400, err(CURSOR_EXPIRED)]);
  });

  test('the cursor carries no workspace, board or query', async () => {
    const t = await many(12);
    const { next } = (await find(t.tokens.member, { q: 'pagination', type: 'cards', limit: '5' }).expect(200)).body.data.cards;
    const payload = JSON.parse(Buffer.from(next.split('.')[0], 'base64url').toString());
    expect(Object.keys(payload).sort()).toEqual(['i', 'n', 's', 't', 'v', 'x']);
    expect(JSON.stringify(payload)).not.toContain(String(t.workspace._id));
    expect(JSON.stringify(payload)).not.toContain('pagination');
  });
});

describe('limits and logging', () => {
  test('60 searches a minute per person; another person is counted separately', async () => {
    const t = await team();
    for (let i = 0; i < 60; i += 1) await find(t.tokens.member, { q: 'anything' }).expect(200);
    const limited = await find(t.tokens.member, { q: 'anything' });
    expect([limited.status, limited.body]).toEqual([429, err('Too many requests. Please try again later.')]);
    await find(t.tokens.admin, { q: 'anything' }).expect(200);
  });

  test('the query never appears in the request log', async () => {
    const t = await team();
    const logs = captureLogs();
    try {
      await find(t.tokens.member, { q: 'very private words' }).expect(200);
    } finally {
      logs.stop();
    }
    const [line] = logs.records.filter((r) => r.event === 'http.request');
    expect(line).toMatchObject({ method: 'GET', route: '/api/search', status: 200 });
    expect(logs.text()).not.toMatch(/private/);
  });
});

describe('search fields on writes', () => {
  test('a new card has its workspace and an empty plain text; a description edit sets the plain text', async () => {
    const t = await team();
    const c = await api.card(t.tokens.owner, t.sprint.id, t.todo.id, 'Fields');
    expect(await Card.findOne({ displayId: c.id }).lean()).toMatchObject({ workspace: t.workspace._id, descriptionText: '' });
    await api.edit(t.tokens.owner, c.id, { description: '<h2>Plan</h2><ul><li>One &amp; two</li><li>Three</li></ul>' }).expect(200);
    expect((await Card.findOne({ displayId: c.id }).lean()).descriptionText).toBe('Plan One & two Three');
  });

  test('a new comment has its card\'s board and workspace', async () => {
    const t = await team();
    const c = await api.card(t.tokens.owner, t.sprint.id, t.todo.id, 'Fields');
    const comment = await api.comment(t.tokens.owner, c.id, 'hello');
    expect(await Comment.findOne({ clientId: comment.id }).lean()).toMatchObject({ board: expect.anything(), workspace: t.workspace._id });
    expect(String((await Comment.findOne({ clientId: comment.id })).board)).toBe(t.sprint.id);
  });
});
