import { randomUUID } from 'node:crypto';
import { CLIENT_ID_PATTERN } from '../models/constants.js';
import { HttpError } from '../utils/httpError.js';
import { onlyFields, readMutationId } from './card.js';

// The request shapes come from the frontend (client/src/stores/boardStore.js, addList) and the
// rules from its mock (client/src/mocks/handlers/boards.js, POST /boards/:id/lists), tightened
// as the card validators are: unknown fields are refused and control characters are not names.

export const MAX_LIST_NAME_LENGTH = 60;
// The mock's message for every unusable name.
export const LIST_NAME_MESSAGE = `Give the list a name of up to ${MAX_LIST_NAME_LENGTH} characters.`;
const CONTROL = /[\u0000-\u001f\u007f]/;
// The shape of a MongoDB id. Lists are found by their client id or their database id, so a
// client id of this shape could stand for another list.
const DATABASE_ID = /^[a-f0-9]{24}$/i;

const fail = (message) => { throw new HttpError(400, message); };

/** Trimmed, 1 to 60 characters, no control characters; spaces inside are kept as sent. */
export function readListName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > MAX_LIST_NAME_LENGTH || CONTROL.test(name)) fail(LIST_NAME_MESSAGE);
  return name;
}

/**
 * The body of POST /api/boards/:id/lists, `{ id?, name, clientMutationId }`. Resolves with the
 * mutation id, the payload to fingerprint (the body without the mutation id, as the mock does)
 * and the normalized input. Without an `id`, one is made the way the frontend makes them
 * ("list_<uuid>"); a repeat of the same request gets the list made the first time.
 */
export function readNewList(body) {
  onlyFields(body, ['id', 'name', 'clientMutationId']);
  const clientMutationId = readMutationId(body.clientMutationId);
  const name = readListName(body.name);
  let id = body.id ?? null;
  if (id !== null && (typeof id !== 'string' || !CLIENT_ID_PATTERN.test(id) || DATABASE_ID.test(id))) fail('That list id is not valid.');
  id ??= `list_${randomUUID()}`;
  const { clientMutationId: omitted, ...payload } = body;
  return { clientMutationId, payload, input: { id, name } };
}

/**
 * The body of PATCH /api/lists/:id, `{ name?, archived?, clientMutationId }` (the frontend's
 * updateList: rename sends `name`, archive and its undo send `archived`). Both may come
 * together; neither is also valid, as in the mock, and still counts as a change. `archived`
 * must be a real boolean. Resolves like readNewList, with `changes` normalized.
 */
export function readListChanges(body) {
  onlyFields(body, ['name', 'archived', 'clientMutationId']);
  const clientMutationId = readMutationId(body.clientMutationId);
  const changes = {};
  // The name first, as the mock checks it: an unusable name changes nothing.
  if (Object.hasOwn(body, 'name')) changes.name = readListName(body.name);
  if (Object.hasOwn(body, 'archived')) {
    if (typeof body.archived !== 'boolean') fail('The archived value is not valid.');
    changes.archived = body.archived;
  }
  const { clientMutationId: omitted, ...payload } = body;
  return { clientMutationId, payload, changes };
}
