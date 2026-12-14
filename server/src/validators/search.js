import { HttpError } from '../utils/httpError.js';

// GET /api/search?q=&type=&limit=&cursor= (Phase 19.0 contract, agreed with Priyanka and Mimansa).
export const SEARCH_TYPES = ['all', 'cards', 'comments', 'notes'];
export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 20;
export const MIN_QUERY = 2;
export const MAX_QUERY = 100;
export const MAX_WORDS = 10;
export const CURSOR_EXPIRED = 'This search has expired. Search again.';

const FIELDS = ['q', 'type', 'limit', 'cursor'];
const DISPLAY_ID = /^tnd-([1-9]\d{0,8})$/i;
const fail = (message) => { throw new HttpError(400, message); };

/**
 * The query string, checked and normalised. Every value must be a plain string: repeated
 * parameters (arrays) and anything else are refused, so no database operator can get through.
 * Resolves to `{ q, displayId, type, limit, cursor }`: `q` is the normalised text for $text
 * (quotes and hyphens turned into spaces, so search syntax cannot be used), or `displayId`
 * ("TND-142") when the query is exactly a card's id.
 */
export function readSearch(query) {
  const input = query ?? {};
  if (Object.keys(input).some((key) => !FIELDS.includes(key))) fail('Check the search and try again.');
  if (Object.values(input).some((value) => typeof value !== 'string')) fail('Check the search and try again.');

  const raw = (input.q ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (raw.length > MAX_QUERY) fail(`Search for at most ${MAX_QUERY} characters.`);

  const type = input.type ?? 'all';
  if (!SEARCH_TYPES.includes(type)) fail('Choose cards, comments, notes or all.');
  const limit = input.limit === undefined ? DEFAULT_LIMIT : (/^\d{1,2}$/.test(input.limit) ? Number(input.limit) : NaN);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) fail(`Ask for 1 to ${MAX_LIMIT} results.`);
  const cursor = input.cursor ?? null;
  // A cursor continues one list; it is checked against the person and search in the service.
  if (cursor !== null && (type === 'all' || !cursor || cursor.length > 600)) fail(CURSOR_EXPIRED);

  const id = raw.match(DISPLAY_ID);
  if (id) return { q: null, displayId: `TND-${id[1]}`, type, limit, cursor };

  // `"` makes a phrase and a leading `-` excludes a word in MongoDB's $text: both become spaces.
  const q = raw.replace(/["“”-]/g, ' ').replace(/\s+/g, ' ').trim();
  if (q.length < MIN_QUERY) fail(`Type at least ${MIN_QUERY} characters to search.`);
  if (q.split(' ').length > MAX_WORDS) fail(`Search for at most ${MAX_WORDS} words.`);
  return { q, displayId: null, type, limit, cursor };
}
