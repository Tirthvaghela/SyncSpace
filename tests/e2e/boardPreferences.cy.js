// A board remembers how this person last looked at it: its view and its filters
// (client/src/lib/boardView.js, BoardPage.jsx), against the MOCK backend.

const problems = [];
beforeEach(() => {
  problems.length = 0;
  cy.on('window:before:load', (win) => {
    ['error', 'warn'].forEach((level) => {
      const original = win.console[level];
      win.console[level] = (...args) => { problems.push(args.join(' ')); original.apply(win.console, args); };
    });
  });
});
afterEach(() => { expect(problems, 'console errors and warnings').to.deep.equal([]); });

const KEY = 'syncspace.boardView.tv.sprint-4';
function visit(path, { saved } = {}) {
  cy.visit(path, {
    onBeforeLoad(win) {
      win.localStorage.setItem('syncspace.mock.auto', 'off');
      win.localStorage.setItem('syncspace.mock.refresh', 'tv');
      if (saved) win.localStorage.setItem(KEY, JSON.stringify(saved));
    },
  });
}
const selected = (label) => cy.contains('[role=tablist][aria-label="Board view"] [role=tab]', label).should('have.attr', 'aria-selected', 'true');
const dueChip = () => cy.contains('button', 'Due this week');
// Retries until the stored entry has the expected part.
const saved = (part, value) => cy.window().should((win) => expect(JSON.parse(win.localStorage.getItem(KEY))?.[part]).to.deep.equal(value));

describe('Board preferences', () => {
  it('opens on the view last used, from a plain link and after a reload', () => {
    visit('/b/sprint-4');
    selected('Board');
    cy.contains('[role=tab]', 'Table').click();
    selected('Table');
    saved('view', 'table');
    // A plain link back to the board, from the Boards page.
    cy.visit('/boards');
    cy.get('a[href="/b/sprint-4"]').first().click();
    cy.location('pathname').should('equal', '/b/sprint-4');
    cy.location('search').should('equal', '');
    selected('Table');
    visit('/b/sprint-4');
    selected('Table');
    cy.get('table').should('be.visible');
  });

  it('a link that names a view wins, and becomes the remembered one', () => {
    visit('/b/sprint-4?view=calendar', { saved: { view: 'table' } });
    selected('Calendar');
    saved('view', 'calendar');
  });

  it('keeps the filters, per board, and Clear forgets them', () => {
    visit('/b/sprint-4');
    dueChip().should('have.attr', 'aria-pressed', 'false').click();
    dueChip().should('have.attr', 'aria-pressed', 'true');
    cy.get('button[aria-label^="Show cards assigned to Priyanka"]').click();
    saved('filters', { users: ['pa'], priorities: [], dueThisWeek: true });
    cy.reload();
    dueChip().should('have.attr', 'aria-pressed', 'true');
    cy.get('button[aria-label^="Show cards assigned to Priyanka"]').should('have.attr', 'aria-pressed', 'true');
    cy.contains('button', /^Clear · \d+ of \d+ shown$/).click();
    dueChip().should('have.attr', 'aria-pressed', 'false');
    cy.reload();
    dueChip().should('have.attr', 'aria-pressed', 'false');
    cy.contains('button', /^Clear ·/).should('not.exist');
  });

  it('drops people who left the workspace and ignores a damaged entry', () => {
    visit('/b/sprint-4', { saved: { view: 'nonsense', filters: { users: ['gone-user'], priorities: 'high', dueThisWeek: 'yes' } } });
    selected('Board');
    dueChip().should('have.attr', 'aria-pressed', 'false');
    cy.contains('button', /^Clear ·/).should('not.exist');
    cy.get('[data-card-id]').should('have.length.greaterThan', 3);
  });

  it('"n" from another view switches to Board to add the card', () => {
    visit('/b/sprint-4', { saved: { view: 'table' } });
    selected('Table');
    cy.get('body').type('n');
    selected('Board');
    cy.get('textarea[aria-label="Card title"]').should('be.focused');
  });
});
