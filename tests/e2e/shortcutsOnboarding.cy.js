// Keyboard shortcuts (client/src/features/shell/shortcuts.js, ShortcutsDialog.jsx), Home's "Get
// started" tips (features/home/GettingStarted.jsx) and empty states that offer a next step,
// against the MOCK backend.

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
// Changes the mock database (shared by every tab through localStorage), then reloads.
function changeDb(change) {
  cy.window().then({ timeout: 20000 }, async (win) => {
    const db = await load(win, '/src/mocks/db.js');
    const data = db.readDb();
    change(data);
    db.writeDb(data);
  });
  cy.reload();
}
const typeKeys = (keys) => cy.get('body').type(keys);
const shortcuts = () => cy.contains('[role=dialog]', 'Shortcuts');
const home = () => cy.contains('h1', 'Tirth');

describe('Keyboard shortcuts', () => {
  it('"?" lists every group, and Esc closes the list', () => {
    visit('/home');
    home();
    typeKeys('?');
    shortcuts().should('be.visible').within(() => {
      ['Anywhere', 'On a board', 'Calendar', 'Comments', 'Notes'].forEach((group) => cy.get(`section[aria-label="${group}"]`).should('exist'));
      cy.contains('dt', 'Go to Boards').next('dd').should('contain', 'G').and('contain', 'then').and('contain', 'B');
      cy.contains('dt', 'Search and commands').next('dd').invoke('text').should('match', /(Ctrl|⌘)\+K/);
    });
    cy.get('body').type('{esc}');
    shortcuts().should('not.exist');
  });

  it('single keys do nothing while typing in a field', () => {
    visit('/boards');
    cy.contains('button', 'New board').click();
    cy.get('[role=dialog] input').first().type('a?b/gn');
    cy.get('[role=dialog] input').first().should('have.value', 'a?b/gn');
    cy.contains('[role=dialog]', 'Shortcuts').should('not.exist');
    cy.get('[aria-label="Command palette"]').should('not.exist');
    cy.location('pathname').should('eq', '/boards');
  });

  it('"/" opens search; "G" then a letter goes to a page', () => {
    visit('/home');
    home();
    typeKeys('/');
    cy.get('[aria-label="Command palette"]').should('be.visible');
    cy.focused().should('have.attr', 'aria-label', 'Type a command or search cards');
    cy.get('body').type('{esc}');
    cy.get('[aria-label="Command palette"]').should('not.exist');
    typeKeys('gb');
    cy.location('pathname').should('eq', '/boards');
    typeKeys('gn');
    cy.location('pathname').should('eq', '/notes');
    typeKeys('gt');
    cy.location('pathname').should('eq', '/tasks');
    // "G" alone, then too late: nothing happens.
    typeKeys('g');
    cy.wait(1700);
    typeKeys('h');
    cy.location('pathname').should('eq', '/tasks');
  });

  it('"N" on a board opens a new card field; not for a viewer', () => {
    visit('/b/sprint-4');
    cy.get('[data-list-id]').should('have.length.greaterThan', 1);
    cy.get('textarea[aria-label="Card title"]').should('not.exist');
    typeKeys('n');
    cy.get('textarea[aria-label="Card title"]').should('be.visible').and('be.focused');
    cy.get('textarea[aria-label="Card title"]').type('{esc}');
    changeDb((db) => { db.memberships.find((m) => m.userId === 'tv' && m.workspaceId === 'team-3').role = 'viewer'; });
    cy.get('[data-list-id]').should('have.length.greaterThan', 1);
    typeKeys('n');
    cy.wait(300);
    cy.get('textarea[aria-label="Card title"]').should('not.exist');
  });

  it('the command palette offers the list too', () => {
    visit('/home');
    home();
    cy.get('body').type('{ctrl}k');
    cy.get('[aria-label="Command palette"] input').type('shortcuts');
    cy.contains('[role=option]', 'Keyboard shortcuts').click();
    shortcuts().should('be.visible');
  });
});

describe('Home: Get started', () => {
  const panel = () => cy.get('section[aria-labelledby=getting-started]');

  it('shows the steps left for this role; trying search completes them and the tips go', () => {
    visit('/home');
    // The seeded workspace has boards, cards and five members: only search is left.
    panel().should('be.visible').within(() => {
      cy.contains('3 of 4 done');
      cy.get('[data-step=board][data-done]').should('exist');
      cy.get('[data-step=card][data-done]').should('exist');
      cy.get('[data-step=invite][data-done]').should('exist');
      cy.get('[data-step=search]').should('not.have.attr', 'data-done');
      cy.get('[role=progressbar]').should('have.attr', 'aria-valuenow', '3');
      cy.contains('button', 'Try search').click();
    });
    cy.get('[aria-label="Command palette"]').should('be.visible');
    cy.get('body').type('{esc}');
    panel().should('not.exist');
    cy.reload();
    home();
    panel().should('not.exist');
  });

  it('can be hidden, and stays hidden after a reload', () => {
    visit('/home');
    panel().within(() => cy.get('button[aria-label="Hide these tips"]').click());
    panel().should('not.exist');
    cy.reload();
    home();
    panel().should('not.exist');
  });

  it('a viewer sees only the step a viewer can do', () => {
    visit('/home');
    home();
    changeDb((db) => { db.memberships.find((m) => m.userId === 'tv' && m.workspaceId === 'team-3').role = 'viewer'; });
    panel().within(() => {
      cy.contains('0 of 1 done');
      cy.get('[data-step]').should('have.length', 1).and('have.attr', 'data-step', 'search');
    });
  });
});

describe('Empty states offer a next step', () => {
  it('My Tasks, Inbox, Activity and Notes, for someone with nothing yet', () => {
    visit('/tasks');
    cy.contains('h1', 'My Tasks');
    changeDb((db) => {
      db.cards.forEach((c) => { c.assigneeIds = []; });
      db.notifications = [];
      db.activity = [];
      db.notes = [];
    });
    cy.contains('Nothing assigned to you');
    cy.contains('a', 'Browse boards').click();
    cy.location('pathname').should('eq', '/boards');

    visit('/inbox');
    cy.contains('All caught up');
    cy.contains('a', 'Go to My Tasks').should('have.attr', 'href', '/tasks');

    visit('/activity');
    cy.contains('Nothing has happened yet');
    cy.contains('a', 'Go to Boards').should('have.attr', 'href', '/boards');

    visit('/notes');
    // The empty state's own button (the page header has one as well).
    cy.contains('h2', 'No notes yet').parent().contains('button', 'New note').click();
    cy.contains('[role=dialog]', 'New note').should('be.visible');
  });
});
