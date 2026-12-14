// Snippets and highlights for search results (Phase 19.0): plain text only, at most 160
// characters around the first match, "…" where cut; highlights are [start, end) offsets into the
// snippet of whole words that start with a query word. Built from escaped words, never from
// raw input, so no query can change the pattern.

export const SNIPPET_LENGTH = 160;
const ELLIPSIS = '…';
const escape = (word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The distinct lowercase words of a normalised query. */
export const queryWords = (q) => [...new Set(q.toLowerCase().split(' ').filter(Boolean))];

const pattern = (words) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.map(escape).join('|')})[\\p{L}\\p{N}]*`, 'giu');

/** [start, end) ranges in `text` of words starting with one of `words`. */
export function highlights(text, words) {
  if (!text || !words.length) return [];
  return [...text.matchAll(pattern(words))].map((m) => [m.index, m.index + m[0].length]);
}

/** Whether `text` has a word starting with one of `words`. */
export const mentions = (text, words) => highlights(text, words).length > 0;

/**
 * Up to 160 characters of `text` around its first match (or its start), as
 * `{ snippet, highlights }`; the offsets are into the snippet, its "…" included.
 */
export function snippetOf(text, words) {
  const source = String(text ?? '');
  if (!source) return { snippet: '', highlights: [] };
  const first = highlights(source, words)[0];
  let start = 0;
  if (first && source.length > SNIPPET_LENGTH) {
    start = Math.max(0, Math.min(first[0] - 40, source.length - SNIPPET_LENGTH));
    // Start at a word, not in the middle of one.
    if (start > 0) {
      const space = source.lastIndexOf(' ', start);
      start = space >= 0 && first[0] - space <= 60 ? space + 1 : start;
    }
  }
  let end = Math.min(source.length, start + SNIPPET_LENGTH);
  if (end < source.length) {
    const space = source.lastIndexOf(' ', end);
    if (space > start + SNIPPET_LENGTH / 2) end = space;
  }
  const snippet = `${start > 0 ? ELLIPSIS : ''}${source.slice(start, end).trim()}${end < source.length ? ELLIPSIS : ''}`;
  return { snippet, highlights: highlights(snippet, words) };
}
