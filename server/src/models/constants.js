// Shared with the frontend contract in README.md. Keep the values identical.
export const ROLES = ['owner', 'admin', 'member', 'viewer'];
export const INVITABLE_ROLES = ['admin', 'member', 'viewer'];
export const INVITATION_STATUSES = ['pending', 'accepted', 'declined', 'revoked'];
export const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
export const LIST_STAGES = ['progress', 'review', 'done'];
// The reactions a comment can get, in the order they are shown.
export const REACTIONS = ['👍', '❤️', '🎉', '😄', '👀', '🚀'];
// Saved board views (BoardView.js): what a view shows and how many a board may hold.
export const BOARD_VIEWS = ['board', 'table', 'calendar', 'timeline', 'workload'];
export const MAX_SAVED_VIEWS_PER_PERSON = 20; // a person's own views on one board
export const MAX_SHARED_VIEWS_PER_BOARD = 30;
export const NOTIFICATION_TYPES = ['mention', 'assignment', 'due', 'comment', 'role'];
export const MEMBER_COLORS = Array.from({ length: 8 }, (_, i) => `var(--user-${i + 1})`);

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/; // calendar dates, no time zone
export const LABEL_PATTERN = /^[a-z0-9-]{1,24}$/;
export const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/; // ids the frontend creates, such as "c_<uuid>"
export const TOKEN_HASH_PATTERN = /^[a-f0-9]{64}$/; // SHA-256 in hex, see src/utils/tokenHash.js
export const DISPLAY_ID_PATTERN = /^TND-[1-9]\d*$/;

// A calendar date that exists, such as "2026-12-01". Empty means no date.
export const isCalendarDate = (value) => value == null
  // Month 13 or day 32 is an invalid Date, whose toISOString() would throw.
  || (DATE_PATTERN.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value));

// Size limits, checked when a card or comment is created, inside the same transaction that raises
// the board version, so two requests at once cannot both pass the last free place. Reading a board
// or a card's comments therefore never meets more than these, and nothing is ever left out.
export const MAX_CARDS_PER_BOARD = 1000;
export const MAX_COMMENTS_PER_CARD = 500;
