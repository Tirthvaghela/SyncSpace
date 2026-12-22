// One way to switch a board's views (client/src/features/boards/BoardPage.jsx, FilterBar.jsx): the
// Board / Table / Calendar / Timeline tabs, on every view, Timeline included. The rail has no
// Calendar or Timeline entries (client/src/features/shell/nav.js); a board in any view is under
// Boards. Against the MOCK backend (board sprint-4).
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

const VIEWS = ['Board', 'Table', 'Calendar', 'Timeline', 'Workload'];
function visit(path) {
  cy.visit(path, { onBeforeLoad(win) { win.localStorage.setItem('syncspace.mock.auto', 'off'); win.localStorage.setItem('syncspace.mock.refresh', 'tv'); } });
}
const tabs = () => cy.get('[role=tablist][aria-label="Board view"]');
const selected = (label) => tabs().within(() => {
  for (const v of VIEWS) cy.contains('[role=tab]', v).should('have.attr', 'aria-selected', v === label ? 'true' : 'false');
});
const choose = (label) => tabs().contains('[role=tab]', label).click();
const at = (view) => {
  cy.location('pathname').should('eq', '/b/sprint-4');
  cy.location('search').should('eq', view === 'board' ? '?view=board' : `?view=${view}`);
};
const shows = {
  board: () => cy.contains('[data-list-id]', 'To do').should('be.visible'),
  table: () => cy.get('table').should('be.visible'),
  calendar: () => cy.get('[data-testid=calendar]').should('exist'),
  timeline: () => cy.get('[data-testid=timeline]').should('exist'),
  workload: () => cy.get('[data-testid=workload]').should('be.visible'),
};
const noSideScroll = () => cy.document().then((doc) => {
  expect(doc.documentElement.scrollWidth, 'no horizontal page scroll').to.be.at.most(doc.documentElement.clientWidth);
});

describe('Board views: one selector', () => {
  it('the rail has no Calendar or Timeline entries, and Boards still opens the board list', () => {
    visit('/home');
    cy.get('nav[aria-label=Main]').filter(':visible').within(() => {
      cy.get('a[href="/calendar"], a[href="/timeline"]').should('not.exist');
      cy.get('a[href="/boards"]').click();
    });
    cy.location('pathname').should('eq', '/boards');
  });

  it('every view shows all five tabs, with the current one selected, and Boards active in the rail', () => {
    for (const view of ['board', 'table', 'calendar', 'timeline', 'workload']) {
      visit(`/b/sprint-4?view=${view}`);
      shows[view]();
      tabs().find('[role=tab]').should('have.length', 5).then(($t) => expect([...$t].map((t) => t.textContent.trim())).to.deep.equal(VIEWS));
      selected(view[0].toUpperCase() + view.slice(1));
      cy.get('nav[aria-label=Main] a[href="/boards"]').should('have.attr', 'aria-current', 'page');
    }
  });

  it('switches between every pair the brief names, keeping the board, without a page reload', () => {
    visit('/b/sprint-4');
    shows.board();
    cy.window().then((win) => { win.notReloaded = true; });
    choose('Timeline'); at('timeline'); shows.timeline(); selected('Timeline');
    choose('Board'); at('board'); shows.board(); selected('Board');
    choose('Timeline'); choose('Calendar'); at('calendar'); shows.calendar(); selected('Calendar');
    choose('Table'); at('table'); shows.table(); selected('Table');
    choose('Timeline'); at('timeline'); shows.timeline(); selected('Timeline');
    cy.window().its('notReloaded').should('equal', true);
  });

  it('Back and Forward step through the views', () => {
    visit('/b/sprint-4');
    shows.board();
    choose('Calendar'); at('calendar');
    choose('Timeline'); at('timeline');
    cy.go('back'); at('calendar'); shows.calendar(); selected('Calendar');
    cy.go('back'); cy.location('search').should('eq', ''); shows.board(); selected('Board');
    cy.go('forward'); at('calendar'); selected('Calendar');
    cy.go('forward'); at('timeline'); shows.timeline(); selected('Timeline');
  });

  it('choosing the view already shown adds no history entry', () => {
    visit('/b/sprint-4?view=timeline');
    shows.timeline();
    cy.window().then((win) => cy.wrap(win.history.length).as('before'));
    choose('Timeline');
    cy.get('@before').then((before) => cy.window().its('history.length').should('equal', before));
  });

  [['desktop', 1440, 900], ['tablet', 820, 1180], ['phone', 390, 844]].forEach(([name, w, h]) => {
    it(`${name}: the tabs are reachable on Timeline, they switch views, and nothing scrolls sideways`, () => {
      cy.viewport(w, h);
      visit('/b/sprint-4?view=timeline');
      shows.timeline();
      tabs().scrollIntoView().should('be.visible');
      noSideScroll();
      choose('Calendar'); at('calendar'); shows.calendar();
      noSideScroll();
      // Neither the rail nor the phone's bottom bar (and its More menu) lists Calendar or Timeline.
      cy.get('a[href="/calendar"], a[href="/timeline"]').should('not.exist');
      if (name !== 'desktop') {
        cy.get('nav[aria-label=Main]').filter(':visible').contains('button', 'More').click();
        cy.get('[role=dialog]').within(() => cy.contains(/^(Calendar|Timeline)$/).should('not.exist'));
      }
    });
  });
});
