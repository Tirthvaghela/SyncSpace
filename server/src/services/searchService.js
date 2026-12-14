import mongoose from 'mongoose';
import { readAuthConfig } from '../config/auth.js';
import { Board, Card, Comment, List, Note } from '../models/index.js';
import { HttpError } from '../utils/httpError.js';
import { readCursor, signCursor } from '../utils/searchCursor.js';
import { mentions, queryWords, snippetOf } from '../utils/searchSnippet.js';
import { CURSOR_EXPIRED } from '../validators/search.js';
import { listId, visibleBoardIds, workspaceAccess } from './boardService.js';

// GET /api/search (Phase 19.2 and 19.3, contract agreed in Phase 19.0; notes added in Phase 20):
// cards, comments and live notes of the active workspace that the person may open now.
//
// Scope is part of every database query, never a filter afterwards: workspace = the active one
// (from the session), board among visibleBoardIds (a Viewer: shared boards only), and nothing on
// an archived list. Counts are never returned. Pages continue with a signed cursor that carries
// only where the last page ended; the scope is worked out again on every page.

export const SEARCH_CAP = 100; // results per type, over all pages
export const SEARCH_MAX_TIME_MS = 2000;
export const TOO_SLOW = 'Search is taking too long. Try more specific words.';

const oid = (id) => new mongoose.Types.ObjectId(id);
const byId = (docs) => new Map(docs.map((doc) => [String(doc._id), doc]));

// Where this person may search: the active workspace (403 without one), its boards they may
// open, and the lists of those boards that are archived.
async function scopeOf(user) {
  const { workspaceId } = await workspaceAccess(user);
  const boards = await visibleBoardIds(user);
  const archived = boards.length ? (await List.find({ board: { $in: boards }, archived: true }, { _id: 1 }).lean()).map((l) => l._id) : [];
  return { workspaceId: oid(String(workspaceId)), boards, archived };
}

// One page of a text search, best match first, then by id; `after` continues a cursor. `omit`
// leaves fields out of what is read (a note's document state is never needed here).
async function textPage(model, match, { after, take, omit }) {
  const pipeline = [
    { $match: match },
    { $addFields: { _score: { $meta: 'textScore' } } },
    ...(after ? [{ $match: { $or: [{ _score: { $lt: after.s } }, { _score: after.s, _id: { $gt: oid(after.i) } }] } }] : []),
    { $sort: { _score: -1, _id: 1 } },
    { $limit: take + 1 },
    ...(omit ? [{ $project: Object.fromEntries(omit.map((field) => [field, 0])) }] : []),
  ];
  try {
    return await model.aggregate(pipeline).option({ maxTimeMS: SEARCH_MAX_TIME_MS });
  } catch (error) {
    if (error?.code === 50 || error?.codeName === 'MaxTimeMSExpired') throw new HttpError(503, TOO_SLOW);
    throw error;
  }
}

// The page and its cursor, within the 100-result cap.
async function paged(model, match, { type, binding, secret, after, limit, omit }) {
  const before = after?.n ?? 0;
  const take = Math.min(limit, SEARCH_CAP - before);
  if (take <= 0) return { rows: [], next: null };
  const found = await textPage(model, match, { after, take, omit });
  const rows = found.slice(0, take);
  const more = found.length > take && before + take < SEARCH_CAP;
  const last = rows.at(-1);
  const next = more ? signCursor({ secret, binding, payload: { t: type, s: last._score, i: String(last._id), n: before + rows.length } }) : null;
  return { rows, next };
}

// Card results, with their board and list; a card whose list was archived or removed in the
// moment since the query is dropped.
async function cardItems(rows, words) {
  const [boards, lists] = await Promise.all([
    Board.find({ _id: { $in: rows.map((c) => c.board) } }, { name: 1 }).lean(),
    List.find({ _id: { $in: rows.map((c) => c.list) } }, { name: 1, clientId: 1, stage: 1, archived: 1 }).lean(),
  ]);
  const boardsById = byId(boards);
  const listsById = byId(lists);
  return rows.flatMap((card) => {
    const board = boardsById.get(String(card.board));
    const list = listsById.get(String(card.list));
    if (!board || !list || list.archived) return [];
    let match = 'description';
    let snippet = null;
    let marks = [];
    if (mentions(card.title, words)) match = 'title';
    else if (card.labels?.some((label) => mentions(label, words))) match = 'labels';
    else {
      ({ snippet, highlights: marks } = snippetOf(card.descriptionText, words));
      if (!snippet) snippet = null;
    }
    return [{
      id: card.displayId, title: card.title, boardId: String(board._id), boardName: board.name,
      listId: listId(list), listName: list.name, done: list.stage === 'done', match, snippet, highlights: marks,
    }];
  });
}

// Comment results, with their card and board; a comment whose card or list went away in the
// moment since the query is dropped.
async function commentItems(rows, words) {
  const cards = await Card.find({ _id: { $in: rows.map((c) => c.card) } }, { displayId: 1, title: 1, board: 1, list: 1 }).lean();
  const [boards, lists] = await Promise.all([
    Board.find({ _id: { $in: cards.map((c) => c.board) } }, { name: 1 }).lean(),
    List.find({ _id: { $in: cards.map((c) => c.list) } }, { archived: 1 }).lean(),
  ]);
  const cardsById = byId(cards);
  const boardsById = byId(boards);
  const listsById = byId(lists);
  return rows.flatMap((comment) => {
    const card = cardsById.get(String(comment.card));
    const board = card && boardsById.get(String(card.board));
    const list = card && listsById.get(String(card.list));
    if (!card || !board || !list || list.archived) return [];
    const { snippet, highlights: marks } = snippetOf(comment.text, words);
    return [{
      id: comment.clientId, cardId: card.displayId, cardTitle: card.title, boardId: String(board._id), boardName: board.name,
      authorId: String(comment.author), createdAt: comment.createdAt.toISOString(), edited: Boolean(comment.editedAt), snippet, highlights: marks,
    }];
  });
}

// Note results, with their board; a note whose board went away in the moment since the query is
// dropped. Only the title and the stored plain text are used: never the document state, its
// stored edits or its history.
async function noteItems(rows, words) {
  const boards = byId(await Board.find({ _id: { $in: rows.map((n) => n.board) } }, { name: 1 }).lean());
  return rows.flatMap((note) => {
    const board = boards.get(String(note.board));
    if (!board) return [];
    const inTitle = mentions(note.title, words);
    const { snippet, highlights: marks } = inTitle && !mentions(note.text, words) ? { snippet: null, highlights: [] } : snippetOf(note.text, words);
    return [{
      id: String(note._id), title: note.title, boardId: String(board._id), boardName: board.name,
      match: inTitle ? 'title' : 'text', snippet: snippet || null, highlights: snippet ? marks : [], updatedAt: note.updatedAt.toISOString(),
    }];
  });
}

// A query that is exactly a card's id ("TND-142"): that card if the person may see it, else
// nothing (never a 404, so it does not tell whether the card exists).
async function byDisplayId({ boards, archived }, displayId) {
  const card = await Card.findOne({ displayId, board: { $in: boards }, list: { $nin: archived } }).lean();
  if (!card) return [];
  const [item] = await cardItems([card], []);
  return item ? [{ ...item, match: 'id', snippet: null, highlights: [] }] : [];
}

/**
 * Searches the active workspace for `input` from readSearch. Resolves with
 * `{ cards, comments, notes }` (or just the one asked for by `type`), each `{ items, next }`.
 */
export async function search(user, { q, displayId, type, limit, cursor }) {
  const scope = await scopeOf(user);
  const secret = readAuthConfig().jwt.secret;
  const types = type === 'all' ? ['cards', 'comments', 'notes'] : [type];
  const binding = (t) => [String(user._id), String(scope.workspaceId), q ?? displayId, t, String(limit)];

  let after = null;
  if (cursor) {
    after = readCursor({ secret, binding: binding(type), cursor });
    if (!after || after.t !== type) throw new HttpError(400, CURSOR_EXPIRED);
  }

  const data = {};
  if (displayId) {
    for (const t of types) data[t] = { items: t === 'cards' && !after ? await byDisplayId(scope, displayId) : [], next: null };
    return data;
  }
  if (!scope.boards.length) {
    for (const t of types) data[t] = { items: [], next: null };
    return data;
  }

  const words = queryWords(q);
  const base = { $text: { $search: q }, workspace: scope.workspaceId, board: { $in: scope.boards } };
  if (types.includes('cards')) {
    const { rows, next } = await paged(Card, { ...base, list: { $nin: scope.archived } }, { type: 'cards', binding: binding('cards'), secret, after, limit });
    data.cards = { items: await cardItems(rows, words), next };
  }
  if (types.includes('comments')) {
    // Comments on cards in archived lists are left out by card (decision 2 of Phase 19.0).
    const hidden = scope.archived.length
      ? (await Card.find({ board: { $in: scope.boards }, list: { $in: scope.archived } }, { _id: 1 }).lean()).map((c) => c._id)
      : [];
    const { rows, next } = await paged(Comment, { ...base, card: { $nin: hidden } }, { type: 'comments', binding: binding('comments'), secret, after, limit });
    data.comments = { items: await commentItems(rows, words), next };
  }
  if (types.includes('notes')) {
    // Boards have no archive, so every note of a board one may open is searched.
    const { rows, next } = await paged(Note, base, { type: 'notes', binding: binding('notes'), secret, after, limit, omit: ['state'] });
    data.notes = { items: await noteItems(rows, words), next };
  }
  return data;
}
