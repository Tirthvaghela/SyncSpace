// The starter lists of each board template. Copied from the frontend's contract
// (client/src/mocks/handlers/boards.js, TEMPLATES and STAGES; the picker is
// client/src/features/boards/templates.js). Keep them identical. Templates have no starter
// cards: the card counts in the picker only draw its thumbnails.
export const BOARD_TEMPLATES = Object.freeze({
  sprint: ['Backlog', 'To do', 'In progress', 'Review', 'Done'],
  bugs: ['New', 'Confirmed', 'Fixing', 'Verified'],
  content: ['Ideas', 'Drafting', 'Editing', 'Scheduled'],
  blank: ['List 1', 'List 2', 'List 3'],
});

// Which lists count as in progress, in review or done (counts, Home progress, "done" cards).
const STAGES = { 'In progress': 'progress', Review: 'review', Done: 'done', Fixing: 'progress', Verified: 'done', Drafting: 'progress', Editing: 'review', Scheduled: 'done' };

export const isBoardTemplate = (id) => typeof id === 'string' && Object.hasOwn(BOARD_TEMPLATES, id);

/** The lists for `template`, in order: positions 1, 2, 3… as the frontend expects. */
export const starterLists = (template) => BOARD_TEMPLATES[template].map((name, i) => ({ name, position: i + 1, stage: STAGES[name] ?? null }));
