// The app's navigation (client/src/features/shell/nav.js, Rail.jsx, CommandPalette.jsx), against the
// MOCK backend: Integrations was dropped (never built) and appears nowhere, its old address goes to
// Home, and every remaining rail entry opens its page. As the owner (tv), who sees the admin entries.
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

function visit(path) {
  cy.visit(path, { onBeforeLoad(win) { win.localStorage.setItem('syncspace.mock.auto', 'off'); win.localStorage.setItem('syncspace.mock.refresh', 'tv'); } });
}
const rail = () => cy.get('nav[aria-label=Main]').filter(':visible');

describe('Navigation without Integrations', () => {
  it('desktop: no Integrations in the rail; every remaining entry opens its page', () => {
    cy.viewport(1440, 900);
    visit('/home');
    rail().find('a[href="/integrations"]').should('not.exist');
    rail().contains(/integrations/i).should('not.exist');
    const pages = ['/home', '/tasks', '/inbox', '/boards', '/notes', '/activity', '/members', '/monitoring', '/settings'];
    rail().find('a[href]').then(($links) => {
      const hrefs = [...$links].map((a) => a.getAttribute('href'));
      for (const href of pages) expect(hrefs, href).to.include(href);
    });
    for (const href of pages) {
      rail().find(`a[href="${href}"]`).last().click(); // the workspace badge also links to /home
      cy.location('pathname').should('eq', href);
      rail().find(`a[href="${href}"][aria-current=page]`).should('have.length', 1);
      cy.get('main h1, main h2').should('exist');
      cy.contains('Not built yet').should('not.exist');
    }
  });

  it('phone: not in the bottom bar or its More menu', () => {
    cy.viewport(390, 844);
    visit('/home');
    rail().find('a[href="/integrations"]').should('not.exist');
    rail().contains('button', 'More').click();
    cy.get('[role=dialog]').should('be.visible').within(() => {
      cy.contains(/integrations/i).should('not.exist');
      cy.contains('Members').should('exist');
      cy.contains('Settings').should('exist');
    });
  });

  it('Ctrl+K: no Integrations command', () => {
    visit('/home');
    cy.contains('h2', 'My next up').should('be.visible'); // the shortcut is listened for once the app has loaded
    cy.get('body').type('{ctrl}k');
    cy.get('[role=dialog][aria-label="Command palette"] input').should('be.focused').type('Integrations');
    cy.get('[role=dialog][aria-label="Command palette"]').within(() => {
      cy.get('[role=option]').filter((_, el) => /integrations/i.test(el.textContent)).should('not.exist');
    });
    cy.get('[role=dialog][aria-label="Command palette"] input').clear().type('Monitoring');
    cy.get('[role=option]').filter((_, el) => el.textContent.trim() === 'Monitoring').should('have.length', 1);
  });

  it('the old address goes to Home, without a "Not built yet" page', () => {
    visit('/integrations');
    cy.location('pathname').should('eq', '/home');
    cy.contains('h2', 'My next up').should('be.visible');
    cy.contains('Not built yet').should('not.exist');
  });
});
