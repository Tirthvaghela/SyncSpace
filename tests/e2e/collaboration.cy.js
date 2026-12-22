// Collaboration on cards, against the MOCK backend: formatting in comments
// (features/comments/CommentText.jsx), reactions (Reactions.jsx), saved board views shared with
// the team (features/boards/SavedViews.jsx) and who else has a card open (cards/CardViewers.jsx).

const problems = [];
beforeEach(() => {
  problems.length = 0;
  cy.on('window:before:load', (win) => {
    win.performance.setResourceTimingBufferSize(2000);
    ['error', 'warn'].forEach((level) => {
      const original = win.console[level];
      win.console[level] = (...args) => { problems.push(args.join(' ')); original.apply(win.console, args); };
    });
  });
});
afterEach(() => { expect(problems, 'console errors and warnings').to.deep.equal([]); });

function visit(path, { user = 'tv' } = {}) {
  cy.visit(path, {
    onBeforeLoad(win) {
      win.localStorage.setItem('syncspace.mock.auto', 'off');
      win.localStorage.setItem('syncspace.mock.refresh', user);
    },
  });
}
function load(win, path) {
  const url = win.performance.getEntriesByType('resource').map((e) => e.name).reverse().find((name) => new URL(name).pathname === path) ?? path;
  return new win.Function('url', 'return import(url)')(url);
}
function changeDb(change) {
  cy.window().then({ timeout: 20000 }, async (win) => {
    const db = await load(win, '/src/mocks/db.js');
    const data = db.readDb();
    change(data);
    db.writeDb(data);
  });
  cy.reload();
}
const asViewer = (id) => changeDb((db) => { db.memberships.find((m) => m.userId === id).role = 'viewer'; db.boards.forEach((b) => { b.sharedWithGuests = true; b.viewerIds = [...new Set([...(b.viewerIds ?? []), id])]; }); });
const pane = () => cy.get('[data-testid=card-pane]');
// Waits until the mock database holds what `check` expects (the mock answers after its latency).
const stored = (check) => cy.window().should((win) => expect(check(JSON.parse(win.localStorage.getItem('syncspace.mock.db.v1')))).to.equal(true));
const reacted = (commentId, emoji, userId) => stored((db) => Boolean(db.comments.find((c) => c.id === commentId)?.reactions?.find((r) => r.emoji === emoji)?.userIds.includes(userId)));
const comments = () => pane().find('[data-testid=comment]');
const composer = () => pane().find('textarea[aria-label="Write a comment"]');
const send = (text) => { composer().type(text, { delay: 0 }); composer().type('{enter}'); };

describe('Formatting in comments', () => {
  it('shows bold, italic, code, links, lists and code blocks; nothing else becomes a link', () => {
    visit('/b/sprint-4/c/TND-152');
    send('**Ship** it _today_, run `npm test` and see https://example.com/notes.{shift+enter}- first{shift+enter}- second{shift+enter}```{shift+enter}const a = 1;{shift+enter}```{shift+enter}Not a link: [click](javascript:alert(1)) and snake_case_name stays.');
    comments().last().within(() => {
      cy.contains('strong', 'Ship');
      cy.contains('em', 'today');
      cy.contains('code', 'npm test');
      // The trailing full stop is not part of the address.
      cy.get('a[href="https://example.com/notes"]').should('have.attr', 'rel', 'noopener noreferrer nofollow').and('have.attr', 'target', '_blank');
      cy.get('ul li').should('have.length', 2).first().should('have.text', 'first');
      cy.contains('pre', 'const a = 1;');
      cy.get('a').should('have.length', 1);
      cy.contains('p', 'snake_case_name stays').find('em').should('not.exist');
    });
  });

  it('the toolbar and Ctrl+B wrap the selection; the list button starts each line with "- "', () => {
    visit('/b/sprint-4/c/TND-152');
    composer().type('make this loud', { delay: 0 });
    composer().then(($t) => $t[0].setSelectionRange(10, 14));
    pane().find('[role=toolbar][aria-label=Formatting] button[aria-label^=Bold]').click();
    composer().should('have.value', 'make this **loud**');
    composer().clear().type('soft', { delay: 0 }).then(($t) => $t[0].setSelectionRange(0, 4));
    composer().type('{ctrl+i}');
    composer().should('have.value', '_soft_');
    composer().clear().type('one{shift+enter}two', { delay: 0 }).then(($t) => $t[0].setSelectionRange(0, 7));
    pane().find('button[aria-label="Bulleted list"]').click();
    composer().should('have.value', '- one\n- two');
  });
});

describe('Reactions', () => {
  it('adds and removes a reaction; it stays after a reload and names who reacted', () => {
    visit('/b/sprint-4/c/TND-142');
    comments().first().within(() => {
      cy.get('button[aria-label="Add a reaction"]').click();
    });
    cy.get('[role=dialog][aria-label="Choose a reaction"] button[aria-label=party]').click();
    comments().first().find('[role=group][aria-label=Reactions] button[aria-pressed=true]')
      .should('contain.text', '🎉1').and('have.attr', 'aria-label', 'You reacted with party. Remove yours');
    reacted('c1', '🎉', 'tv');
    cy.reload();
    comments().first().find('button[aria-pressed=true]').should('contain.text', '🎉1').click();
    comments().first().find('[aria-label=Reactions] button[aria-pressed]').should('not.exist');
    stored((db) => !db.comments.find((c) => c.id === 'c1').reactions.length);
  });

  it("another person's reaction joins the same chip", () => {
    visit('/b/sprint-4/c/TND-142', { user: 'pa' });
    comments().first().find('button[aria-label="Add a reaction"]').click();
    cy.get('[role=dialog][aria-label="Choose a reaction"] button[aria-label="thumbs up"]').click();
    comments().first().find('button[aria-pressed=true]').should('contain.text', '👍1');
    reacted('c1', '👍', 'pa');
    visit('/b/sprint-4/c/TND-142');
    comments().first().find('button[aria-pressed=false]').should('have.attr', 'aria-label', 'Priyanka reacted with thumbs up. Add yours').click();
    comments().first().find('button[aria-pressed=true]').should('contain.text', '👍2').and('have.attr', 'aria-label', 'Priyanka and you reacted with thumbs up. Remove yours');
  });

  it('a Viewer sees reactions but cannot add any', () => {
    visit('/b/sprint-4/c/TND-142', { user: 'pa' });
    comments().first().find('button[aria-label="Add a reaction"]').click();
    cy.get('[role=dialog][aria-label="Choose a reaction"] button[aria-label=rocket]').click();
    comments().first().find('button[aria-pressed=true]').should('contain.text', '🚀1');
    reacted('c1', '🚀', 'pa');
    asViewer('pa');
    comments().first().find('[aria-label=Reactions] [role=img]').should('have.attr', 'aria-label', 'You reacted with rocket');
    pane().find('button[aria-label="Add a reaction"]').should('not.exist');
  });
});

describe('Saved views', () => {
  const views = () => cy.contains('button', /^Views$/);
  const menu = () => cy.get('[role=dialog][aria-label="Saved views"]');

  it('saves the filters and view, shares them with the team, and applies them later', () => {
    visit('/b/sprint-4');
    cy.contains('[role=tab]', 'Table').click();
    cy.contains('button', 'Due this week').click();
    views().click();
    menu().should('contain', 'No saved views yet');
    menu().find('input').type('Due soon');
    menu().find('[role=checkbox]').click().should('have.attr', 'aria-checked', 'true');
    menu().contains('button', 'Save view').click();
    menu().contains('li', 'Due soon').should('contain', 'table · shared by you').find('button[aria-current=true]').should('exist');
    cy.get('body').type('{esc}');
    // Back to Board, unfiltered, then the saved view brings both back.
    cy.contains('[role=tab]', 'Board').click();
    cy.contains('button', /^Clear ·/).click();
    views().click();
    menu().contains('button', 'Due soon').click();
    cy.contains('[role=tab]', 'Table').should('have.attr', 'aria-selected', 'true');
    cy.contains('button', 'Due this week').should('have.attr', 'aria-pressed', 'true');
    // A teammate sees the shared view, not as theirs to delete.
    visit('/b/sprint-4', { user: 'pa' });
    views().click();
    menu().contains('li', 'Due soon').should('contain', 'shared by Tirth').find('button[aria-label^="Delete"]').should('not.exist');
  });

  it('a personal view stays personal; its owner deletes it', () => {
    visit('/b/sprint-4', { user: 'pa' });
    cy.contains('button', 'Due this week').click();
    views().click();
    menu().find('input').type('Just mine{enter}');
    menu().contains('li', 'Just mine').should('contain', 'only you');
    visit('/b/sprint-4');
    views().click();
    menu().should('contain', 'No saved views yet');
    visit('/b/sprint-4', { user: 'pa' });
    views().click();
    menu().find('button[aria-label="Delete Just mine"]').click();
    menu().should('contain', 'No saved views yet');
  });

  it('an admin may stop sharing a teammate\'s view; a Viewer cannot share', () => {
    visit('/b/sprint-4', { user: 'pa' });
    views().click();
    menu().find('input').type('Team view');
    menu().find('[role=checkbox]').click();
    menu().contains('button', 'Save view').click();
    menu().contains('li', 'Team view');
    visit('/b/sprint-4'); // the owner of the workspace
    views().click();
    menu().find('button[aria-label="Stop sharing Team view"]').click();
    menu().should('not.contain', 'Team view');
    visit('/b/sprint-4', { user: 'mp' });
    asViewer('mp');
    views().click();
    menu().find('[role=checkbox]').should('not.exist');
    menu().find('input').type('Viewer view{enter}');
    menu().contains('li', 'Viewer view').should('contain', 'only you');
  });
});

describe("Who's viewing a card", () => {
  const presence = (entries) => cy.window().then(async (win) => {
    const { usePresenceStore } = await load(win, '/src/stores/presenceStore.js');
    entries.forEach((entry) => usePresenceStore.getState().update(entry));
  });

  const sentence = () => pane().find('[data-testid=card-viewers] > span[title]');

  it('names everyone else who has the card open, once each, and updates as they leave', () => {
    visit('/b/sprint-4/c/TND-152');
    pane().find('[data-testid=card-viewers]').should('have.attr', 'role', 'status').and('have.text', '');
    presence([
      { tabId: 't1', userId: 'pa', boardId: 'sprint-4', cardId: 'TND-152' },
      { tabId: 't2', userId: 'pa', boardId: 'sprint-4', cardId: 'TND-152' }, // a second tab
      { tabId: 't3', userId: 'at', boardId: 'sprint-4', cardId: 'TND-152' },
      { tabId: 't4', userId: 'mp', boardId: 'sprint-4', cardId: 'TND-147' }, // another card
      { tabId: 't5', userId: 'tv', boardId: 'sprint-4', cardId: 'TND-152' }, // me, elsewhere
    ]);
    sentence().should('have.text', 'Priyanka and Aadarsh are here');
    pane().find('[data-testid=card-viewers] [aria-hidden=true] [role=img]').should('have.length', 2);
    presence([{ tabId: 't6', userId: 'mc', boardId: 'sprint-4', cardId: 'TND-152' }, { tabId: 't7', userId: 'mp', boardId: 'sprint-4', cardId: 'TND-152' }]);
    sentence().should('have.text', 'Priyanka, Aadarsh and 2 others are here');
    presence(['t1', 't2', 't3', 't6'].map((tabId) => ({ tabId, left: true })));
    sentence().should('have.text', 'Mimansa is here');
  });
});
