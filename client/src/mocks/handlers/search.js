import { fail, membershipOf, roleOf, sharedWith } from './shared.js';

// GET /search, as the server answers it (README, "Search: GET /api/search"): cards, comments and
// notes of the active workspace on boards I may open, never cards or comments on archived lists;
// results grouped by type, no totals, a `next` cursor while there is more (at most 100 per type).
// Matching is simpler than MongoDB's text search: every result contains a word starting with one
// of the query's words. The cursor is opaque like the server's ("body.signature"): it expires
// after 15 minutes and is bound to the person, workspace, query, type and page size, so a changed
// or reused cursor is refused as the server refuses it. Its signature is a checksum with a key in
// this file, not a secret: the mock only has to behave like the server, not resist attack.
const CAP = 100;
const SNIPPET = 160;
const EXPIRED = 'This search has expired. Search again.';
const DISPLAY_ID = /^tnd-([1-9]\d{0,8})$/i;
const plain = (html) => String(html ?? '').replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const escape = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pattern = (words) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.map(escape).join('|')})[\\p{L}\\p{N}]*`, 'giu');
const marks = (text, words) => [...String(text).matchAll(pattern(words))].map((m) => [m.index, m.index + m[0].length]);

function snippetOf(text, words) {
  const first = marks(text, words)[0];
  const start = first && text.length > SNIPPET ? Math.max(0, Math.min(first[0] - 40, text.length - SNIPPET)) : 0;
  const end = Math.min(text.length, start + SNIPPET);
  const snippet = `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`;
  return { snippet, highlights: marks(snippet, words) };
}

function read(query) {
  const allowed = ['q', 'type', 'limit', 'cursor'];
  if (Object.keys(query).some((k) => !allowed.includes(k))) fail(400, 'Check the search and try again.');
  const raw = String(query.q ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (raw.length > 100) fail(400, 'Search for at most 100 characters.');
  const type = query.type ?? 'all';
  if (!['all', 'cards', 'comments', 'notes'].includes(type)) fail(400, 'Choose cards, comments, notes or all.');
  const limit = query.limit === undefined ? 10 : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) fail(400, 'Ask for 1 to 20 results.');
  if (query.cursor !== undefined && type === 'all') fail(400, EXPIRED);
  const id = raw.match(DISPLAY_ID);
  if (id) return { displayId: `TND-${id[1]}`, q: null, type, limit, cursor: query.cursor };
  const q = raw.replace(/["“”-]/g, ' ').replace(/\s+/g, ' ').trim();
  if (q.length < 2) fail(400, 'Type at least 2 characters to search.');
  if (q.split(' ').length > 10) fail(400, 'Search for at most 10 words.');
  return { displayId: null, q, type, limit, cursor: query.cursor };
}

const TTL_MS = 15 * 60 * 1000;
const b64 = (text) => btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (text) => atob(text.replace(/-/g, '+').replace(/_/g, '/'));
// FNV-1a, twice with different starts: 16 hex characters.
function checksum(text) {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < text.length; i += 1) {
    a = Math.imul(a ^ text.charCodeAt(i), 0x01000193) >>> 0;
    b = Math.imul(b ^ text.charCodeAt(i), 0x5bd1e995) >>> 0;
  }
  return `${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}`;
}
const binding = (ctx, search, workspaceId) => [ctx.user.id, workspaceId, search.q ?? search.displayId, search.type, String(search.limit)].join('|');
const sign = (body, bound) => checksum(`syncspace-mock-search-cursor|${body}|${bound}`);

function cursorFor(bound, search, offset) {
  const body = b64(JSON.stringify({ v: 1, t: search.type, o: offset, x: Math.floor((Date.now() + TTL_MS) / 1000) }));
  return `${body}.${sign(body, bound)}`;
}
function offsetOf(bound, search) {
  if (search.cursor === undefined) return 0;
  const [body, signature, extra] = String(search.cursor).split('.');
  if (body && signature && extra === undefined && signature === sign(body, bound)) {
    try {
      const c = JSON.parse(unb64(body));
      if (c.v === 1 && c.t === search.type && Number.isInteger(c.o) && c.o > 0 && c.o < CAP && c.x * 1000 > Date.now()) return c.o;
    } catch { /* falls through */ }
  }
  return fail(400, EXPIRED);
}

function page(all, search, offset, bound) {
  const end = Math.min(offset + search.limit, CAP, all.length);
  const items = all.slice(offset, end);
  return { items, next: end < Math.min(all.length, CAP) ? cursorFor(bound, search, end) : null };
}

export default [
  ['GET', '/search', (ctx) => {
    const workspaceId = membershipOf(ctx.db, ctx.user.id)?.workspaceId ?? fail(403, 'Join a workspace first.');
    const search = read(ctx.query ?? {});
    const bound = binding(ctx, search, workspaceId);
    const offset = offsetOf(bound, search);
    const boards = ctx.db.boards.filter((b) => b.workspaceId === workspaceId && (roleOf(ctx) !== 'viewer' || sharedWith(b, ctx.user.id)));
    const boardName = new Map(boards.map((b) => [b.id, b.name]));
    const lists = new Map(ctx.db.lists.filter((l) => boardName.has(l.boardId) && !l.archived).map((l) => [l.id, l]));
    const cards = ctx.db.cards.filter((c) => boardName.has(c.boardId) && lists.has(c.listId));
    const cardItem = (card, match, snippet = null, highlights = []) => {
      const list = lists.get(card.listId);
      return { id: card.id, title: card.title, boardId: card.boardId, boardName: boardName.get(card.boardId), listId: list.id, listName: list.name, done: list.stage === 'done', match, snippet, highlights };
    };
    const types = search.type === 'all' ? ['cards', 'comments', 'notes'] : [search.type];
    const data = {};

    if (search.displayId) {
      const card = cards.find((c) => c.id === search.displayId);
      for (const t of types) data[t] = { items: t === 'cards' && card && !offset ? [cardItem(card, 'id')] : [], next: null };
      return data;
    }

    const words = [...new Set(search.q.toLowerCase().split(' '))];
    if (types.includes('cards')) {
      const ranked = cards.flatMap((card) => {
        if (marks(card.title, words).length) return [[0, cardItem(card, 'title')]];
        if ((card.labels ?? []).some((label) => marks(label, words).length)) return [[1, cardItem(card, 'labels')]];
        const text = plain(card.description);
        if (!marks(text, words).length) return [];
        const { snippet, highlights } = snippetOf(text, words);
        return [[2, cardItem(card, 'description', snippet, highlights)]];
      }).sort((a, b) => a[0] - b[0]).map(([, item]) => item);
      data.cards = page(ranked, search, offset, bound);
    }
    if (types.includes('comments')) {
      const byId = new Map(cards.map((c) => [c.id, c]));
      const found = ctx.db.comments.filter((c) => byId.has(c.cardId) && marks(c.text, words).length).map((comment) => {
        const card = byId.get(comment.cardId);
        const { snippet, highlights } = snippetOf(comment.text, words);
        return {
          id: comment.id, cardId: card.id, cardTitle: card.title, boardId: card.boardId, boardName: boardName.get(card.boardId),
          authorId: comment.authorId, createdAt: comment.createdAt, edited: Boolean(comment.edited), snippet, highlights,
        };
      });
      data.comments = page(found, search, offset, bound);
    }
    if (types.includes('notes')) {
      // A note follows its board; its stored plain text and title are searched (mocks/notes.js keeps it).
      const ranked = (ctx.db.notes ?? []).filter((n) => boardName.has(n.boardId)).flatMap((note) => {
        const text = String(note.text ?? '');
        const inTitle = marks(note.title, words).length > 0;
        const inText = marks(text, words).length > 0;
        if (!inTitle && !inText) return [];
        const { snippet, highlights } = inText ? snippetOf(text, words) : { snippet: null, highlights: [] };
        return [[inTitle ? 0 : 1, { id: note.id, title: note.title, boardId: note.boardId, boardName: boardName.get(note.boardId), match: inTitle ? 'title' : 'text', snippet, highlights, updatedAt: note.updatedAt }]];
      }).sort((a, b) => a[0] - b[0]).map(([, item]) => item);
      data.notes = page(ranked, search, offset, bound);
    }
    return data;
  }],
];
