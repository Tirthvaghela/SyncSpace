import { CLIENT_ID_PATTERN, isCalendarDate, LABEL_PATTERN, PRIORITIES } from '../models/constants.js';
import { HttpError } from '../utils/httpError.js';

// The request shapes come from the frontend (client/src/stores/boardStore.js, addCard and
// updateCard) and the rules from its mock (client/src/mocks/handlers/boards.js, VALIDATORS),
// tightened where the Card model is stricter. Unknown fields are refused, never ignored.

export const MAX_TITLE_LENGTH = 200;
export const MAX_DESCRIPTION_LENGTH = 50_000;
export const MAX_LABELS = 10;
export const MAX_ASSIGNEES = 50;
export const MAX_CHECKLIST_ITEMS = 100;
export const MAX_CHECKLIST_TEXT = 200;

const fail = (message) => { throw new HttpError(400, message); };
const shown = (key) => (key.length > 40 ? `${key.slice(0, 37)}...` : key);
const CONTROL = /[\u0000-\u001f\u007f]/;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const distinct = (values) => new Set(values).size === values.length;

export function onlyFields(body, allowed) {
  if (!isPlainObject(body)) fail('Check the form and try again.');
  const unknown = Object.keys(body).find((key) => !allowed.includes(key));
  if (unknown !== undefined) fail(`Unsupported field: ${shown(unknown)}.`);
}

export function readMutationId(value) {
  if (typeof value !== 'string' || !CLIENT_ID_PATTERN.test(value)) fail('Every change needs a valid clientMutationId.');
  return value;
}

function readTitle(value) {
  const title = typeof value === 'string' ? value.trim() : '';
  if (!title || title.length > MAX_TITLE_LENGTH || CONTROL.test(title)) fail(`Give the card a title of up to ${MAX_TITLE_LENGTH} characters.`);
  return title;
}

// Each returns the value to store, or undefined when it is not valid.
const EDITABLE = {
  title: (v) => { try { return readTitle(v); } catch { return undefined; } },
  // HTML from the editor. The editor parses it again into its own schema when shown.
  description: (v) => (typeof v === 'string' && v.length <= MAX_DESCRIPTION_LENGTH ? v : undefined),
  priority: (v) => (PRIORITIES.includes(v) ? v : undefined),
  // Calendar dates ("2026-12-05") or null to clear. That the start is not after the due date is
  // checked with the stored card (services/cardService.js, updateCard).
  startDate: (v) => (v === null || (typeof v === 'string' && isCalendarDate(v)) ? v : undefined),
  dueDate: (v) => (v === null || (typeof v === 'string' && isCalendarDate(v)) ? v : undefined),
  labels: (v) => (Array.isArray(v) && v.length <= MAX_LABELS && v.every((l) => typeof l === 'string' && LABEL_PATTERN.test(l)) && distinct(v) ? v : undefined),
  assigneeIds: (v) => (Array.isArray(v) && v.length <= MAX_ASSIGNEES && v.every((id) => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id)) && distinct(v) ? v : undefined),
  checklist: (v) => {
    if (!Array.isArray(v) || v.length > MAX_CHECKLIST_ITEMS) return undefined;
    const items = [];
    for (const item of v) {
      if (!isPlainObject(item) || Object.keys(item).some((k) => !['id', 'text', 'done'].includes(k))) return undefined;
      const text = typeof item.text === 'string' ? item.text.trim() : '';
      if (typeof item.id !== 'string' || !CLIENT_ID_PATTERN.test(item.id) || !text || text.length > MAX_CHECKLIST_TEXT || typeof item.done !== 'boolean') return undefined;
      items.push({ id: item.id, text, done: item.done });
    }
    return distinct(items.map((i) => i.id)) ? items : undefined;
  },
};
export const EDITABLE_FIELDS = Object.keys(EDITABLE);

/**
 * The body of POST /api/boards/:id/cards, `{ listId, title, position, clientMutationId }`.
 * Resolves with the mutation id, the payload to fingerprint (the body without the id, as the
 * mock does) and the normalized input. `position` is checked; the server then places the card
 * at the end of the list, which is where the frontend adds cards.
 */
export function readNewCard(body) {
  onlyFields(body, ['listId', 'title', 'position', 'clientMutationId']);
  const clientMutationId = readMutationId(body.clientMutationId);
  const title = readTitle(body.title);
  if (typeof body.listId !== 'string' || !CLIENT_ID_PATTERN.test(body.listId)) fail('That list no longer exists.');
  if (typeof body.position !== 'number' || !Number.isFinite(body.position)) fail('The card position is not valid.');
  const { clientMutationId: omitted, ...payload } = body;
  return { clientMutationId, payload, input: { listId: body.listId, title } };
}

/**
 * The body of PATCH /api/cards/:id, `{ changes, clientMutationId }`, where `changes` holds
 * only fields the card editor changes. Resolves like readNewCard, with `changes` normalized.
 */
export function readCardChanges(body) {
  onlyFields(body, ['changes', 'clientMutationId']);
  const clientMutationId = readMutationId(body.clientMutationId);
  if (!isPlainObject(body.changes)) fail('Check the form and try again.');
  const keys = Object.keys(body.changes);
  if (!keys.length) fail('Nothing to change.');
  const changes = {};
  for (const key of keys) {
    if (!Object.hasOwn(EDITABLE, key)) fail(`The ${shown(key)} field can't be changed here.`);
    const value = EDITABLE[key](body.changes[key]);
    if (value === undefined) fail(`The ${key} value is not valid.`);
    changes[key] = value;
  }
  const { clientMutationId: omitted, ...payload } = body;
  return { clientMutationId, payload, changes };
}

/**
 * The body of PATCH /api/cards/:id/move, `{ listId, position, clientMutationId }`, from the
 * frontend's moveTo (client/src/stores/boardStore.js). `position` is the midpoint between the
 * card's new neighbours, chosen by the client, and is kept as sent.
 */
export function readMove(body) {
  onlyFields(body, ['listId', 'position', 'clientMutationId']);
  const clientMutationId = readMutationId(body.clientMutationId);
  if (typeof body.listId !== 'string' || !CLIENT_ID_PATTERN.test(body.listId)) fail('That list no longer exists.');
  if (typeof body.position !== 'number' || !Number.isFinite(body.position)) fail('The card position is not valid.');
  const { clientMutationId: omitted, ...payload } = body;
  return { clientMutationId, payload, input: { listId: body.listId, position: body.position } };
}

/**
 * The body of DELETE /api/cards/:id, `{ clientMutationId }`, from the frontend's deleteCards
 * (client/src/services/api/cards.js sends it as the request body).
 */
export function readDelete(body) {
  onlyFields(body ?? {}, ['clientMutationId']);
  return { clientMutationId: readMutationId(body?.clientMutationId), payload: {} };
}

// GET /api/cards/mine?after=<cursor>: the only parameter is the cursor the previous page gave
// (`next`). The page size is fixed by the server (MY_TASKS_PAGE), so no parameter can raise it.
// Resolves with `{ after }`, null for the first page, or { createdAt, id } to continue after.
const CURSOR = /^[A-Za-z0-9_-]{8,120}$/;
const BAD_CURSOR = "This list can't be continued. Reload the page.";
export function readMyCardsQuery(query) {
  onlyFields(query ?? {}, ['after']);
  if (query?.after === undefined) return { after: null };
  if (typeof query.after !== 'string' || !CURSOR.test(query.after)) fail(BAD_CURSOR);
  let parsed;
  try { parsed = JSON.parse(Buffer.from(query.after, 'base64url').toString('utf8')); } catch { fail(BAD_CURSOR); }
  // 8.64e15 ms is the last valid Date; past it `new Date` is Invalid Date, which the query cannot use.
  if (!parsed || !Number.isSafeInteger(parsed.c) || parsed.c < 0 || parsed.c > 8.64e15 || typeof parsed.i !== 'string' || !/^[a-f0-9]{24}$/.test(parsed.i)) fail(BAD_CURSOR);
  return { after: { createdAt: new Date(parsed.c), id: parsed.i } };
}

/** The cursor that continues after `card` (its creation time and id). */
export const myCardsCursor = (card) => Buffer.from(JSON.stringify({ c: card.createdAt.getTime(), i: String(card._id) }), 'utf8').toString('base64url');
