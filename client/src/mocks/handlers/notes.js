import { uuid } from '../../lib/ids.js';
import { fail, membershipOf, roleOf, sharedWith } from './shared.js';

// /notes as the server answers it (server/src/services/noteService.js): a note follows its board.
// Owners, admins and members edit; a Viewer reads notes of boards shared with them; the creator,
// owners and admins delete. Content lives in the browser (mocks/notes.js); history is empty here.
const EDITORS = ['owner', 'admin', 'member'];
const GONE = 'This note does not exist or was removed.';
const NO_PERMISSION = "You don't have permission to do that.";

const visibleBoards = (ctx) => {
  const workspaceId = membershipOf(ctx.db, ctx.user.id)?.workspaceId ?? fail(403, 'Join a workspace first.');
  return ctx.db.boards.filter((b) => b.workspaceId === workspaceId && (roleOf(ctx) !== 'viewer' || sharedWith(b, ctx.user.id)));
};
const view = (ctx, note) => {
  const role = roleOf(ctx);
  return {
    id: note.id, boardId: note.boardId, title: note.title, excerpt: (note.text ?? '').slice(0, 160),
    createdBy: note.createdBy, updatedBy: note.updatedBy, createdAt: note.createdAt, updatedAt: note.updatedAt,
    canEdit: EDITORS.includes(role), canDelete: ['owner', 'admin'].includes(role) || (EDITORS.includes(role) && note.createdBy === ctx.user.id),
  };
};
function findNote(ctx, { edit = false } = {}) {
  ctx.db.notes ??= [];
  const note = ctx.db.notes.find((n) => n.id === ctx.params[0]) ?? fail(404, GONE);
  const board = ctx.db.boards.find((b) => b.id === note.boardId) ?? fail(404, GONE);
  if (board.workspaceId !== membershipOf(ctx.db, ctx.user.id)?.workspaceId) fail(404, GONE);
  if (!visibleBoards(ctx).some((b) => b.id === board.id)) fail(403, NO_PERMISSION);
  if (edit && !EDITORS.includes(roleOf(ctx))) fail(403, NO_PERMISSION);
  return note;
}
const readTitle = (value) => {
  const title = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!title || title.length > 120) fail(400, 'Give the note a title of up to 120 characters.');
  return title;
};

export default [
  ['GET', '/notes', (ctx) => {
    ctx.db.notes ??= [];
    const boards = visibleBoards(ctx).map((b) => b.id);
    const only = ctx.query?.boardId;
    if (only && !boards.includes(only)) fail(404, 'This board does not exist or was removed.');
    const notes = ctx.db.notes.filter((n) => (only ? n.boardId === only : boards.includes(n.boardId)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { notes: notes.map((n) => view(ctx, n)) };
  }],
  ['POST', '/notes', (ctx) => {
    ctx.db.notes ??= [];
    const board = visibleBoards(ctx).find((b) => b.id === ctx.body?.boardId);
    if (!board) fail(ctx.db.boards.some((b) => b.id === ctx.body?.boardId) ? 403 : 404, 'This board does not exist or was removed.');
    if (!EDITORS.includes(roleOf(ctx))) fail(403, NO_PERMISSION);
    const note = { id: uuid(), boardId: board.id, title: readTitle(ctx.body.title), text: '', createdBy: ctx.user.id, updatedBy: ctx.user.id, createdAt: ctx.now, updatedAt: ctx.now };
    ctx.db.notes.push(note);
    return { note: view(ctx, note) };
  }],
  ['GET', '/notes/:id', (ctx) => ({ note: view(ctx, findNote(ctx)) })],
  ['PATCH', '/notes/:id', (ctx) => {
    const note = findNote(ctx, { edit: true });
    Object.assign(note, { title: readTitle(ctx.body?.title), updatedBy: ctx.user.id, updatedAt: ctx.now });
    return { note: view(ctx, note) };
  }],
  ['DELETE', '/notes/:id', (ctx) => {
    const note = findNote(ctx, { edit: true });
    if (!view(ctx, note).canDelete) fail(403, NO_PERMISSION);
    ctx.db.notes = ctx.db.notes.filter((n) => n.id !== note.id);
    return { note: { id: note.id } };
  }],
  ['GET', '/notes/:id/history', (ctx) => { findNote(ctx); return { snapshots: [] }; }],
];
