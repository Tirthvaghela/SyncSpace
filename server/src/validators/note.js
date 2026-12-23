import { MAX_NOTE_TITLE } from '../models/Note.js';
import { HttpError } from '../utils/httpError.js';
import { onlyFields, readMutationId } from './card.js';

// Bodies of the notes routes (contract agreed with Priyanka). Unknown fields are refused, as
// everywhere else.
const OBJECT_ID = /^[a-f0-9]{24}$/;
const fail = (message) => { throw new HttpError(400, message); };

function readTitle(value) {
  if (typeof value !== 'string') fail('Give the note a title.');
  const title = value.replace(/\s+/g, ' ').trim();
  if (!title || title.length > MAX_NOTE_TITLE) fail(`Give the note a title of up to ${MAX_NOTE_TITLE} characters.`);
  if (/[\u0000-\u001f\u007f]/.test(title)) fail('Give the note a title of up to 120 characters.');
  return title;
}

/** POST /api/notes: `{ boardId, title, clientMutationId }`. */
export function readNewNote(body) {
  const input = body ?? {};
  onlyFields(input, ['boardId', 'title', 'clientMutationId']);
  if (typeof input.boardId !== 'string' || !OBJECT_ID.test(input.boardId)) fail('This board does not exist or was removed.');
  const title = readTitle(input.title);
  return { clientMutationId: readMutationId(input.clientMutationId), payload: { boardId: input.boardId, title }, input: { boardId: input.boardId, title } };
}

/** PATCH /api/notes/:id: `{ title, clientMutationId }`. */
export function readNoteEdit(body) {
  onlyFields(body ?? {}, ['title', 'clientMutationId']);
  const title = readTitle(body?.title);
  return { clientMutationId: readMutationId(body?.clientMutationId), payload: { title }, title };
}

/** DELETE /api/notes/:id and POST …/restore: `{ clientMutationId }`. */
export function readNoteChange(body) {
  onlyFields(body ?? {}, ['clientMutationId']);
  return { clientMutationId: readMutationId(body?.clientMutationId), payload: {} };
}

/** GET /api/notes?boardId=: an optional board. */
export function readNoteList(query) {
  const input = query ?? {};
  if (Object.keys(input).some((key) => key !== 'boardId') || (input.boardId !== undefined && typeof input.boardId !== 'string')) fail('Check the request and try again.');
  if (input.boardId !== undefined && !OBJECT_ID.test(input.boardId)) fail('This board does not exist or was removed.');
  return { boardId: input.boardId ?? null };
}
