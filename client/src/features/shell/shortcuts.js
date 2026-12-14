// Keyboard shortcuts: the ones this file handles anywhere in the app (AppShell.jsx,
// handleShortcut), and the list the "?" dialog shows (ShortcutsDialog.jsx), which also names the
// keys other screens already handle themselves (boards, calendar, comments, notes).

export const MOD = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘' : 'Ctrl';

// "G" then a letter: go to a page.
export const GO_TO = {
  h: ['/home', 'Home'],
  t: ['/tasks', 'My Tasks'],
  i: ['/inbox', 'Inbox'],
  b: ['/boards', 'Boards'],
  n: ['/notes', 'Notes'],
  a: ['/activity', 'Activity'],
  s: ['/settings', 'Settings'],
};
const SEQUENCE_MS = 1500; // how long after "G" the second key counts

// Each entry: the keys, how they are pressed ('+' together, 'then' one after the other, 'or'
// either), and what they do.
export const SHORTCUT_GROUPS = [
  ['Anywhere', [
    { keys: [MOD, 'K'], join: '+', label: 'Search and commands' },
    { keys: ['/'], label: 'Search' },
    { keys: ['?'], label: 'Show these shortcuts' },
    ...Object.entries(GO_TO).map(([key, [, page]]) => ({ keys: ['G', key.toUpperCase()], join: 'then', label: `Go to ${page}` })),
  ]],
  ['On a board', [
    { keys: ['N'], label: 'New card (if you can edit the board)' },
    { keys: ['Enter'], label: 'Open the focused card' },
    { keys: ['Space'], label: 'Pick up or drop the focused card' },
    { keys: ['←', '→', '↑', '↓'], join: 'or', label: 'Move a picked-up card' },
    { keys: ['Esc'], label: 'Cancel a move, or close the open card' },
  ]],
  ['Calendar', [
    { keys: ['Space'], label: 'Pick up or drop a card' },
    { keys: ['←', '→'], join: 'or', label: 'Move it by a day' },
    { keys: ['↑', '↓'], join: 'or', label: 'Move it by a week' },
  ]],
  ['Comments', [
    { keys: ['Enter'], label: 'Send' },
    { keys: ['Shift', 'Enter'], join: '+', label: 'New line' },
    { keys: ['@'], label: 'Mention someone: ↑ ↓ to choose, Enter or Tab to pick' },
  ]],
  ['Notes', [
    { keys: ['/'], label: 'Insert a block or a card (in the editor)' },
    { keys: ['Esc'], label: 'Leave Focus mode' },
  ]],
];

// Typing in a field or an editor: single-key shortcuts must not fire there.
const isTyping = (target) => target instanceof Element
  && Boolean(target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]'));

// The list a new card goes to from the keyboard or the command palette: the second open list
// (the first is usually a backlog), else the first.
export const newCardList = (lists) => lists.filter((l) => !l.archived)[1] ?? lists[0] ?? null;

/**
 * Handles one keydown for the shortcuts above, except Ctrl/⌘ K (AppShell). `state` keeps the "G"
 * sequence between calls; `actions` are { openShortcuts, openSearch, navigate, newCard }, where
 * newCard returns whether there was a board to add to. Returns whether the key was used.
 */
export function handleShortcut(event, state, actions) {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.repeat) return false;
  if (isTyping(event.target)) return false;
  // A modal dialog (including this list and the command palette) keeps its keys to itself.
  if (document.querySelector('[role=dialog][aria-modal=true]')) return false;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (state.goUntil && Date.now() < state.goUntil) {
    state.goUntil = 0;
    const target = GO_TO[key];
    if (!target) return false;
    event.preventDefault();
    actions.navigate(target[0]);
    return true;
  }
  state.goUntil = 0;
  if (event.key === '?') { event.preventDefault(); actions.openShortcuts(); return true; }
  if (key === '/') { event.preventDefault(); actions.openSearch(); return true; }
  if (key === 'g' && !event.shiftKey) { state.goUntil = Date.now() + SEQUENCE_MS; return true; }
  if (key === 'n' && !event.shiftKey && actions.newCard()) { event.preventDefault(); return true; }
  return false;
}
