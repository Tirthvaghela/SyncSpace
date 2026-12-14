// Plain text from the card editor's HTML (TipTap), for search (Card.descriptionText): what a
// person reads, never markup or attributes, so a link's address is neither searchable nor shown.
// The agreed rule (Phase 19.0): drop tags and their attributes, end blocks with a space, decode
// entities, collapse whitespace, keep the first 10,000 characters. No dependency.

export const MAX_SEARCH_TEXT = 10_000;

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
// Elements whose content is never shown as text.
const HIDDEN = /<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
// Tags after which text continues on a new line in the editor.
const BLOCK = /<\/?(p|div|li|ul|ol|h[1-6]|blockquote|pre|tr|td|th|table|section|article|hr)\b[^>]*>|<br\s*\/?>/gi;

function decode(entity, name) {
  if (name[0] === '#') {
    const code = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' ';
  }
  return NAMED[name.toLowerCase()] ?? entity;
}

/** `html` as plain text: no tags, entities decoded, whitespace collapsed, at most 10,000 characters. */
export function htmlToText(html) {
  if (typeof html !== 'string' || !html) return '';
  const text = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(HIDDEN, ' ')
    .replace(BLOCK, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z]+|#39);/g, decode)
    .replace(/\s+/g, ' ')
    .trim();
  // Never cut a character made of two UTF-16 units in half.
  if (text.length <= MAX_SEARCH_TEXT) return text;
  const cut = text.slice(0, MAX_SEARCH_TEXT);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}
