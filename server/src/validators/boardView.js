import { BOARD_VIEWS, CLIENT_ID_PATTERN, PRIORITIES } from '../models/constants.js';
import { HttpError } from '../utils/httpError.js';
import { onlyFields } from './card.js';

// Saved board views (services/boardViewService.js). The shapes come from the frontend
// (client/src/features/boards/SavedViews.jsx) and its mock (client/src/mocks/handlers/boards.js).

export const MAX_VIEW_NAME_LENGTH = 40;
const OBJECT_ID = /^[a-f0-9]{24}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const fail = (message) => { throw new HttpError(400, message); };
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function readName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > MAX_VIEW_NAME_LENGTH || CONTROL.test(name)) fail(`Name the view, up to ${MAX_VIEW_NAME_LENGTH} characters.`);
  return name;
}
function readView(value) {
  if (!BOARD_VIEWS.includes(value)) fail('Choose a view: board, table, calendar, timeline or workload.');
  return value;
}
function readShared(value) {
  if (typeof value !== 'boolean') fail('Say whether the view is shared.');
  return value;
}
const FILTERS = 'Check the filters and try again.';
/** `{ users, priorities, dueThisWeek }`: people as ids (up to 50), known priorities, each once. */
function readFilters(value) {
  if (!isPlainObject(value) || Object.keys(value).some((k) => !['users', 'priorities', 'dueThisWeek'].includes(k))) fail(FILTERS);
  const { users = [], priorities = [], dueThisWeek = false } = value;
  if (!Array.isArray(users) || users.length > 50 || users.some((u) => typeof u !== 'string' || !OBJECT_ID.test(u))) fail(FILTERS);
  if (!Array.isArray(priorities) || priorities.some((p) => !PRIORITIES.includes(p))) fail(FILTERS);
  if (typeof dueThisWeek !== 'boolean') fail(FILTERS);
  return { users: [...new Set(users)], priorities: PRIORITIES.filter((p) => priorities.includes(p)), dueThisWeek };
}

/** POST /api/boards/:id/views: `{ id, name, shared?, view?, filters? }`. */
export function readNewBoardView(body) {
  onlyFields(body, ['id', 'name', 'shared', 'view', 'filters']);
  if (typeof body.id !== 'string' || !CLIENT_ID_PATTERN.test(body.id)) fail('That view id is not valid.');
  return {
    id: body.id,
    name: readName(body.name),
    shared: body.shared === undefined ? false : readShared(body.shared),
    view: body.view === undefined ? 'board' : readView(body.view),
    filters: body.filters === undefined ? { users: [], priorities: [], dueThisWeek: false } : readFilters(body.filters),
  };
}

/** PATCH /api/boards/:id/views/:viewId: any of `{ name, shared, view, filters }`, at least one. */
export function readBoardViewChanges(body) {
  onlyFields(body, ['name', 'shared', 'view', 'filters']);
  const changes = {};
  if (body.name !== undefined) changes.name = readName(body.name);
  if (body.shared !== undefined) changes.shared = readShared(body.shared);
  if (body.view !== undefined) changes.view = readView(body.view);
  if (body.filters !== undefined) changes.filters = readFilters(body.filters);
  if (!Object.keys(changes).length) fail('Nothing to change.');
  return changes;
}
