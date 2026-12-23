// Home (client/src/features/home/HomePage.jsx), the dashboard of the design reference
// (SyncSpace.html), against the MOCK backend: the "All my tasks" link of My next up, and the layout
// at desktop, tablet and phone widths. The data itself is covered by tasksActivitySearch.cy.js.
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

function visit() {
  cy.visit('/home', { onBeforeLoad(win) { win.localStorage.setItem('syncspace.mock.auto', 'off'); } });
  cy.contains('h2', 'My next up').should('be.visible');
}
const noSideScroll = () => cy.document().then((doc) => {
  expect(doc.documentElement.scrollWidth, 'no horizontal page scroll').to.be.at.most(doc.documentElement.clientWidth);
});

describe('Home', () => {
  it('"All my tasks" in My next up opens My Tasks', () => {
    visit();
    cy.contains('h2', 'My next up').parent().contains('a', 'All my tasks').should('have.attr', 'href', '/tasks').click();
    cy.location('pathname').should('eq', '/tasks');
  });

  [
    ['desktop', 1440, 900, { rail: true, bottomNav: false, columns: 2 }],
    ['tablet', 820, 1180, { rail: false, bottomNav: true, columns: 1 }],
    ['phone', 390, 844, { rail: false, bottomNav: true, columns: 1 }],
  ].forEach(([name, width, height, expected]) => {
    it(`${name} (${width}px): every section shown, no sideways scroll, navigation and search reachable`, () => {
      cy.viewport(width, height);
      visit();
      for (const title of ['My next up', 'Boards', 'Online now', 'Activity']) cy.contains('h2', title).should('exist');
      ['Overdue', 'Due this week', 'Unread'].forEach((label) => cy.contains(label).should('be.visible'));
      cy.contains('a', 'All my tasks').should('be.visible');
      noSideScroll();
      cy.get('button[aria-label="Search, jump to, or run a command"]').should('be.visible');
      cy.get('nav[aria-label="Main"]').filter(':visible').should('have.length', 1);
      cy.contains('h2', 'My next up').then(([next]) => cy.contains('h2', 'Online now').then(([online]) => {
        const side = online.getBoundingClientRect().left > next.getBoundingClientRect().right;
        expect(side, 'Online now beside My next up').to.equal(expected.columns === 2);
      }));
      // Touch-sized controls: completing a task and opening it.
      cy.get('[role=checkbox][aria-label^="Complete"]').first().then(([box]) => {
        expect(box.getBoundingClientRect().height).to.be.at.least(44);
      });
    });
  });
});
