// The workspace badge, derived from its name exactly as the server does
// (server/src/services/workspaceService.js, badgeFor): the first letter or digit of the first
// words, up to two ("Team 3 · Weintern" gives "T3"), else the URL's first character. Settings shows
// it as a preview; the server decides it. The badge is never edited on its own (Phase 4 decision).
export function badgeFor(name, slug = '') {
  let badge = '';
  for (const word of String(name).split(' ')) {
    const first = word.match(/[\p{L}\p{N}]/u)?.[0].toUpperCase();
    if (first && badge.length + first.length <= 2) badge += first;
    if (badge.length === 2) break;
  }
  return badge || slug.slice(0, 1).toUpperCase();
}
