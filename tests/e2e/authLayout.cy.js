// The log-in, sign-up and forgot-password pages (client/src/features/auth/AuthPages.jsx and
// parts.jsx) against the MOCK backend: the full-screen light layout, always light even when the
// app is set to dark, and the password show/hide button. Signing in and up themselves are covered
// by coreFlow and invitations.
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

const visit = (path) => cy.visit(path, {
  onBeforeLoad(win) { win.localStorage.setItem('syncspace.mock.auto', 'off'); win.localStorage.setItem('syncspace.mock.refresh', 'none'); },
});
const noSideScroll = () => cy.document().then((doc) => {
  expect(doc.documentElement.scrollWidth, 'no horizontal page scroll').to.be.at.most(doc.documentElement.clientWidth);
});
const story = () => cy.contains('p', 'Plan it. Write it.');

describe('Account pages layout', () => {
  it('log in: links back to the site, the story beside the form, and the form itself', () => {
    cy.viewport(1440, 900);
    visit('/login');
    cy.contains('h1', 'Welcome back').should('be.visible');
    cy.get('header a[aria-label="SyncSpace home"]').should('have.attr', 'href', '/');
    cy.get('header').contains('a', 'Back to site').should('have.attr', 'href', '/');
    story().should('be.visible').closest('[aria-hidden=true]').should('exist');
    cy.contains('a', 'Forgot?').should('have.attr', 'href', '/forgot');
    cy.contains('a', 'Create an account').should('have.attr', 'href', '/signup');
    // The form sits to the right of the story.
    story().then(($s) => cy.get('main').then(($m) => {
      expect($m[0].getBoundingClientRect().left).to.be.greaterThan($s[0].getBoundingClientRect().right);
    }));
  });

  it('stays light when the app theme is dark', () => {
    visit('/login');
    cy.document().then((doc) => { doc.documentElement.dataset.theme = 'dark'; });
    cy.contains('h1', 'Welcome back').should('have.css', 'color', 'rgb(11, 16, 32)');
    cy.get('input[type=email]').should('have.css', 'background-color', 'rgb(247, 248, 252)');
  });

  [['desktop', 1440, 900, true], ['laptop', 1280, 800, true], ['tablet', 820, 1180, false], ['phone', 390, 844, false]].forEach(([name, width, height, wide]) => {
    it(`${name} (${width}px): no sideways scroll; the story only on wide screens`, () => {
      cy.viewport(width, height);
      for (const path of ['/login', '/signup', '/forgot']) {
        visit(path);
        cy.get('h1').should('be.visible');
        story().should(wide ? 'be.visible' : 'not.be.visible');
        noSideScroll();
      }
    });
  });
});

describe('Password show/hide', () => {
  it('log in: hidden by default, shown and hidden again, value kept, never submits', () => {
    visit('/login');
    cy.get('input[autocomplete=current-password]').as('pw').should('have.attr', 'type', 'password').type('syncspace-demo');
    cy.get('button[aria-label="Show password"]').as('toggle').should('have.attr', 'aria-pressed', 'false').and('have.attr', 'type', 'button');
    cy.get('@toggle').click();
    cy.get('@pw').should('have.attr', 'type', 'text').and('have.value', 'syncspace-demo');
    cy.get('@toggle').should('have.attr', 'aria-pressed', 'true').and('have.attr', 'title', 'Hide password');
    cy.location('pathname').should('eq', '/login'); // the button didn't submit the form
    cy.get('@toggle').click();
    cy.get('@pw').should('have.attr', 'type', 'password').and('have.value', 'syncspace-demo');
  });

  it('log in still works after showing the password', () => {
    visit('/login');
    cy.get('input[type=email]').type('priyanka@team3.dev');
    cy.get('input[autocomplete=current-password]').type('syncspace-demo');
    cy.get('button[aria-label="Show password"]').click();
    cy.contains('button', /^Log in$/).click();
    cy.location('pathname').should('not.eq', '/login');
  });

  it('sign up: the toggle works and the strength checklist still follows the typing', () => {
    visit('/signup');
    cy.get('input[autocomplete=new-password]').as('pw').should('have.attr', 'type', 'password').type('abc');
    cy.get('[role=img][aria-label^="Password strength"]').invoke('attr', 'aria-label').then((before) => {
      cy.get('button[aria-label="Show password"]').click();
      cy.get('@pw').should('have.attr', 'type', 'text').type('defghij-12');
      cy.get('[role=img][aria-label^="Password strength"]').invoke('attr', 'aria-label').should('not.eq', before);
    });
  });

  it('Settings: every password field has its own toggle', () => {
    cy.visit('/settings', { onBeforeLoad(win) { win.localStorage.setItem('syncspace.mock.auto', 'off'); } });
    cy.get('input[autocomplete=current-password]').should('exist');
    cy.get('input[type=password]').its('length').then((count) => {
      cy.get('button[aria-label="Show password"]').should('have.length', count);
    });
  });
});
