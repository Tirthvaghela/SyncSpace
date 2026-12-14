import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';
import * as Y from 'yjs';
import app from '../../src/app.js';
import { searchIndexPlan } from '../../src/jobs/searchIndexes.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Membership, Note, NoteSnapshot, NoteUpdate, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { acceptUpdate, FRAGMENT, openDoc, resetNoteDocs, saveDoc } from '../../src/services/noteDocs.js';
import { SEARCH_CAP } from '../../src/services/searchService.js';
import { signCursor } from '../../src/utils/searchCursor.js';
import { CURSOR_EXPIRED } from '../../src/validators/search.js';
import { useTestDatabase } from '../setup/database.js';

// Notes in GET /api/search (Phase 20): `type=notes`, and notes in `type=all`. A note follows its
// board, so search shows a note exactly when the person may open its board now; it searches the
// title and the stored plain text only, never the document state, its edits or its history.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(120_000);

let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_nsearch_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => { await Promise.all(rateLimitStores.map((store) => store.resetAll())); });
afterEach(() => { resetNoteDocs(); jest.restoreAllMocks(); });

const person = (first, n) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`, passwordHash, color: `var(--user-${n})`, verified: true,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const authed = (call, token) => call.set('Authorization', `Bearer ${token}`);
const find = (token, query) => authed(request(app).get('/api/search').query(query), token);
const err = (message) => ({ success: false, message });
const titles = (res) => res.body.data.notes.items.map((n) => n.title).sort();

// Tirth owns team-3 (Aadarsh admin, Mimansa member, Vera a Viewer shared on Sprint, Manish a
// Viewer shared on nothing); Ada owns another workspace whose note uses the same words.
async function team() {
  const [owner, admin, member, vera, manish, ada] = await Promise.all(['Tirth', 'Aadarsh', 'Mimansa', 'Vera', 'Manish', 'Ada'].map((f, i) => person(f, (i % 8) + 1)));
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [u, role] of [[owner, 'owner'], [admin, 'admin'], [member, 'member'], [vera, 'viewer'], [manish, 'viewer']]) {
    await Membership.create({ user: u._id, workspace: workspace._id, role });
    await User.updateOne({ _id: u._id }, { activeWorkspace: workspace._id });
  }
  const other = await Workspace.create({ name: 'Elsewhere', slug: 'elsewhere', badge: 'EL', owner: ada._id });
  await Membership.create({ user: ada._id, workspace: other._id, role: 'owner' });
  await User.updateOne({ _id: ada._id }, { activeWorkspace: other._id });
  const tokens = Object.fromEntries(await Promise.all(Object.entries({ owner, admin, member, vera, manish, ada }).map(async ([k, u]) => [k, await signIn(u)])));
  const board = async (token, name) => (await authed(request(app).post('/api/boards'), token).send({ name, template: 'sprint' }).expect(201)).body.data;
  const sprint = await board(tokens.owner, 'Sprint 14');
  const hiring = await board(tokens.owner, 'Hiring');
  await Board.updateOne({ _id: sprint.id }, { viewers: [vera._id] });
  const theirs = await board(tokens.ada, 'Their board');
  return { owner, admin, member, vera, manish, ada, workspace, other, tokens, sprint, hiring, theirs };
}
// A note made through the API, with `text` as its stored plain text (what a fold writes).
async function note(token, boardId, title, text = '') {
  const { note: made } = (await authed(request(app).post('/api/notes'), token).send({ boardId, title, clientMutationId: mid() }).expect(201)).body.data;
  if (text) await Note.updateOne({ _id: made.id }, { text });
  return made;
}

describe('notes in search', () => {
  test('type=notes returns only notes, title above text, with plain-text snippets, highlights and board names', async () => {
    const t = await team();
    const inTitle = await note(t.tokens.member, t.sprint.id, 'Retro: deployment pipeline', 'What went well this sprint');
    const inText = await note(t.tokens.member, t.hiring.id, 'Interview loop', `${'Long preamble about the hiring process. '.repeat(6)}We should automate the deployment of the take-home task.`);
    const res = await find(t.tokens.member, { q: 'deployment', type: 'notes' }).expect(200);
    expect(Object.keys(res.body.data)).toEqual(['notes']);
    const [first, second] = res.body.data.notes.items;
    expect(first).toEqual({
      id: inTitle.id, title: 'Retro: deployment pipeline', boardId: t.sprint.id, boardName: 'Sprint 14',
      match: 'title', snippet: null, highlights: [], updatedAt: expect.any(String),
    });
    expect(second).toMatchObject({ id: inText.id, boardName: 'Hiring', match: 'text' });
    expect(second.snippet.length).toBeLessThanOrEqual(162);
    expect(second.snippet.startsWith('…')).toBe(true);
    const [[from, to]] = second.highlights;
    expect(second.snippet.slice(from, to)).toBe('deployment');
    expect(res.body.data.notes.next).toBeNull();
  });

  test('type=all returns cards, comments and notes; cards and comments behave as before', async () => {
    const t = await team();
    await note(t.tokens.member, t.sprint.id, 'Kickoff agenda', 'Discuss the kickoff');
    const res = await find(t.tokens.member, { q: 'kickoff' }).expect(200);
    expect(Object.keys(res.body.data)).toEqual(['cards', 'comments', 'notes']);
    expect(res.body.data.cards).toEqual({ items: [], next: null });
    expect(res.body.data.comments).toEqual({ items: [], next: null });
    expect(titles(res)).toEqual(['Kickoff agenda']);
    // A card's exact id finds no notes.
    expect((await find(t.tokens.member, { q: 'TND-1' }).expect(200)).body.data.notes).toEqual({ items: [], next: null });
    expect((await find(t.tokens.member, { q: 'kickoff', type: 'cards' }).expect(200)).body.data).toEqual({ cards: { items: [], next: null } });
  });

  test('the stored plain text is what is searched: text typed in the live editor, after it is saved', async () => {
    const t = await team();
    const made = await note(t.tokens.member, t.sprint.id, 'Standup');
    const entry = await openDoc(made.id);
    const doc = new Y.Doc();
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('Blocked on the <b>flaky</b> websocket & retry test')]);
    doc.getXmlFragment(FRAGMENT).insert(0, [paragraph]);
    await acceptUpdate(entry, Y.encodeStateAsUpdate(doc), t.member._id);
    await saveDoc(entry);
    const [hit] = (await find(t.tokens.member, { q: 'websocket', type: 'notes' }).expect(200)).body.data.notes.items;
    // Text as typed, markup characters included as text (the client shows it as text, never HTML).
    expect(hit).toMatchObject({ id: made.id, match: 'text', snippet: 'Blocked on the <b>flaky</b> websocket & retry test' });
    expect(JSON.stringify(hit)).not.toMatch(/state|version|createdBy|updatedBy|canEdit/);
  });

  test('document state, stored edits and history are never searched or returned', async () => {
    const t = await team();
    const made = await note(t.tokens.member, t.sprint.id, 'Plain title', 'visible words');
    await Note.updateOne({ _id: made.id }, { state: Buffer.from('zebracorn hidden in the binary state') });
    await NoteUpdate.create({ note: made.id, update: Buffer.from('zebracorn in an edit'), user: t.member._id });
    await NoteSnapshot.create({ note: made.id, workspace: t.workspace._id, board: t.sprint.id, title: 'zebracorn snapshot', state: Buffer.from('x'), text: 'zebracorn snapshot text', reason: 'auto' });
    expect((await find(t.tokens.member, { q: 'zebracorn' }).expect(200)).body.data.notes.items).toEqual([]);
    const res = await find(t.tokens.member, { q: 'visible', type: 'notes' }).expect(200);
    expect(Object.keys(res.body.data.notes.items[0]).sort()).toEqual(['boardId', 'boardName', 'highlights', 'id', 'match', 'snippet', 'title', 'updatedAt']);
  });
});

describe('who sees which notes', () => {
  test('owners, admins and members see every board\'s notes; a Viewer only shared boards; nobody sees another workspace', async () => {
    const t = await team();
    await note(t.tokens.member, t.sprint.id, 'Roadmap on sprint');
    await note(t.tokens.member, t.hiring.id, 'Roadmap on hiring');
    await note(t.tokens.ada, t.theirs.id, 'Roadmap elsewhere');
    for (const who of ['owner', 'admin', 'member']) {
      expect(titles(await find(t.tokens[who], { q: 'roadmap', type: 'notes' }).expect(200))).toEqual(['Roadmap on hiring', 'Roadmap on sprint']);
    }
    expect(titles(await find(t.tokens.vera, { q: 'roadmap', type: 'notes' }).expect(200))).toEqual(['Roadmap on sprint']);
    expect(titles(await find(t.tokens.manish, { q: 'roadmap' }).expect(200))).toEqual([]);
    expect(titles(await find(t.tokens.ada, { q: 'roadmap', type: 'notes' }).expect(200))).toEqual(['Roadmap elsewhere']);
  });

  test('sharing revoked or the role lowered: gone from the next search; removed from the workspace: 403', async () => {
    const t = await team();
    await note(t.tokens.member, t.sprint.id, 'Retro sprint');
    await note(t.tokens.member, t.hiring.id, 'Retro hiring');
    expect(titles(await find(t.tokens.vera, { q: 'retro', type: 'notes' }).expect(200))).toEqual(['Retro sprint']);
    await Board.updateOne({ _id: t.sprint.id }, { viewers: [] });
    expect(titles(await find(t.tokens.vera, { q: 'retro', type: 'notes' }).expect(200))).toEqual([]);
    await Membership.updateOne({ user: t.member._id }, { role: 'viewer' });
    expect(titles(await find(t.tokens.member, { q: 'retro', type: 'notes' }).expect(200))).toEqual([]);
    await Membership.deleteOne({ user: t.member._id });
    expect((await find(t.tokens.member, { q: 'retro', type: 'notes' })).status).toBe(403);
  });

  test('a deleted note is gone at once; a note whose board no longer exists never appears', async () => {
    const t = await team();
    const gone = await note(t.tokens.member, t.sprint.id, 'Ephemeral note');
    await note(t.tokens.member, t.hiring.id, 'Ephemeral orphan');
    await authed(request(app).delete(`/api/notes/${gone.id}`), t.tokens.member).send({ clientMutationId: mid() }).expect(200);
    await Board.deleteOne({ _id: t.hiring.id });
    expect((await find(t.tokens.owner, { q: 'ephemeral', type: 'notes' }).expect(200)).body.data.notes).toEqual({ items: [], next: null });
  });

  test('a note stored with another workspace than its board never leaks into this one', async () => {
    const t = await team();
    // Written directly, past the API: a board of team-3 but Ada's workspace.
    await Note.create({ workspace: t.other._id, board: t.sprint.id, title: 'Crossed wires', createdBy: t.ada._id });
    expect(titles(await find(t.tokens.owner, { q: 'crossed', type: 'notes' }).expect(200))).toEqual([]);
    expect(titles(await find(t.tokens.ada, { q: 'crossed', type: 'notes' }).expect(200))).toEqual([]);
  });
});

describe('pages and cursors for notes', () => {
  async function many(n) {
    const t = await team();
    const docs = Array.from({ length: n }, (_, i) => ({ workspace: t.workspace._id, board: t.sprint.id, title: `Planning note ${i}`, text: 'planning', createdBy: t.member._id }));
    await Note.insertMany(docs);
    return t;
  }

  test('pages cover every note once, then next is null; hidden notes never take page slots', async () => {
    const t = await many(12);
    // 30 matching notes Vera may not see (Hiring is not shared with her).
    await Note.insertMany(Array.from({ length: 30 }, (_, i) => ({ workspace: t.workspace._id, board: t.hiring.id, title: `Planning hidden ${i}`, createdBy: t.member._id })));
    const seen = [];
    let cursor;
    do {
      const res = await find(t.tokens.vera, { q: 'planning', type: 'notes', limit: '5', ...(cursor && { cursor }) }).expect(200);
      const { items, next } = res.body.data.notes;
      expect(items.length).toBe(next ? 5 : 2);
      seen.push(...items.map((i) => i.title));
      cursor = next;
    } while (cursor);
    expect(seen).toHaveLength(12);
    expect(new Set(seen).size).toBe(12);
    expect(seen.every((title) => title.startsWith('Planning note'))).toBe(true);
  });

  test(`never more than ${SEARCH_CAP} notes`, async () => {
    const t = await many(SEARCH_CAP + 5);
    let total = 0;
    let cursor;
    do {
      const res = await find(t.tokens.member, { q: 'planning', type: 'notes', limit: '20', ...(cursor && { cursor }) }).expect(200);
      // No page is empty: the 100th result ends the list without a cursor to an empty page.
      expect(res.body.data.notes.items.length).toBeGreaterThan(0);
      total += res.body.data.notes.items.length;
      cursor = res.body.data.notes.next;
    } while (cursor);
    expect(total).toBe(SEARCH_CAP);
  });

  test('a notes cursor works only for the same person, workspace, query, type and page size, unedited and unexpired', async () => {
    const t = await many(8);
    const first = await find(t.tokens.member, { q: 'planning', type: 'notes', limit: '5' }).expect(200);
    const cursor = first.body.data.notes.next;
    expect(cursor).toEqual(expect.any(String));
    await find(t.tokens.member, { q: 'planning', type: 'notes', limit: '5', cursor }).expect(200);
    const refused = await Promise.all([
      find(t.tokens.admin, { q: 'planning', type: 'notes', limit: '5', cursor }),
      find(t.tokens.member, { q: 'planning notes', type: 'notes', limit: '5', cursor }),
      find(t.tokens.member, { q: 'planning', type: 'cards', limit: '5', cursor }),
      find(t.tokens.member, { q: 'planning', type: 'comments', limit: '5', cursor }),
      find(t.tokens.member, { q: 'planning', type: 'all', limit: '5', cursor }),
      find(t.tokens.member, { q: 'planning', type: 'notes', limit: '4', cursor }),
      find(t.tokens.member, { q: 'planning', type: 'notes', limit: '5', cursor: `${cursor.split('.')[0]}x.${cursor.split('.')[1]}` }),
      find(t.tokens.member, { q: 'planning', type: 'notes', limit: '5', cursor: 'not-a-cursor' }),
    ]);
    for (const res of refused) expect([res.status, res.body]).toEqual([400, err(CURSOR_EXPIRED)]);
    // A cursor signed for cards cannot continue notes, even with the same binding otherwise.
    const cardCursor = signCursor({
      secret: process.env.JWT_ACCESS_SECRET, binding: [String(t.member._id), String(t.workspace._id), 'planning', 'notes', '5'],
      payload: { t: 'cards', s: 1, i: 'a'.repeat(24), n: 5 },
    });
    expect((await find(t.tokens.member, { q: 'planning', type: 'notes', limit: '5', cursor: cardCursor })).status).toBe(400);
    const expired = signCursor({
      secret: process.env.JWT_ACCESS_SECRET, binding: [String(t.member._id), String(t.workspace._id), 'planning', 'notes', '5'],
      payload: { t: 'notes', s: 1, i: 'a'.repeat(24), n: 5 }, now: Date.now() - 16 * 60 * 1000,
    });
    expect((await find(t.tokens.member, { q: 'planning', type: 'notes', limit: '5', cursor: expired })).status).toBe(400);
    // Another workspace: the old cursor no longer verifies.
    await Membership.create({ user: t.member._id, workspace: t.other._id, role: 'member' });
    await User.updateOne({ _id: t.member._id }, { activeWorkspace: t.other._id });
    expect((await find(t.tokens.member, { q: 'planning', type: 'notes', limit: '5', cursor })).status).toBe(400);
  });

  test('access is checked again on every page: revoked between pages, the next page is empty', async () => {
    const t = await many(8);
    const { next } = (await find(t.tokens.vera, { q: 'planning', type: 'notes', limit: '5' }).expect(200)).body.data.notes;
    await Board.updateOne({ _id: t.sprint.id }, { viewers: [] });
    expect((await find(t.tokens.vera, { q: 'planning', type: 'notes', limit: '5', cursor: next }).expect(200)).body.data.notes).toEqual({ items: [], next: null });
  });
});

describe('the search index script', () => {
  test('lists the search indexes, creates only missing ones, and never changes an existing one', async () => {
    await Note.init();
    expect(await searchIndexPlan()).toEqual([
      { collection: 'cards', name: 'card_search', status: 'present' },
      { collection: 'comments', name: 'comment_search', status: 'present' },
      { collection: 'notes', name: 'note_search', status: 'present' },
    ]);
    await Note.collection.dropIndex('note_search');
    expect((await searchIndexPlan()).at(-1)).toEqual({ collection: 'notes', name: 'note_search', status: 'missing' });
    expect((await Note.collection.indexes()).some((i) => i.name === 'note_search')).toBe(false); // a dry run wrote nothing
    expect((await searchIndexPlan({ write: true })).at(-1).status).toBe('created');
    const created = (await Note.collection.indexes()).find((i) => i.name === 'note_search');
    expect(created).toMatchObject({ key: { workspace: 1, _fts: 'text', _ftsx: 1 }, weights: { title: 10, text: 1 }, default_language: 'english', language_override: '_searchLanguage' });
    // Same name, other fields: reported, left alone.
    await Note.collection.dropIndex('note_search');
    await Note.collection.createIndex({ title: 'text' }, { name: 'note_search' });
    expect((await searchIndexPlan({ write: true })).at(-1).status).toBe('different');
    expect((await Note.collection.indexes()).find((i) => i.name === 'note_search').weights).toEqual({ title: 1 });
  });

  test('a database without the collections yet: everything is missing, nothing is created on a dry run', async () => {
    await Promise.all(['cards', 'comments', 'notes'].map((name) => mongoose.connection.db.dropCollection(name).catch(() => {})));
    expect((await searchIndexPlan()).map((p) => p.status)).toEqual(['missing', 'missing', 'missing']);
    const names = (await mongoose.connection.db.listCollections().toArray()).map((c) => c.name);
    expect(names).not.toEqual(expect.arrayContaining(['notes']));
  });
});
