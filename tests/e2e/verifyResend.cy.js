// The verification page's resend control, against the mock backend.
// A real link carries a random 43-character token; the mock rejects it like an expired one.
const REAL_LIKE_TOKEN = 'Q2xhdWRlVGVzdFRva2VuX29ubHlfZm9yX2N5cHJlc3M';
let problems;
let sent;

beforeEach(() => {
  problems = [];
  sent = [];
  cy.on('window:before:load', (win) => {
    win.performance.setResourceTimingBufferSize(2000);
    ['error', 'warn'].forEach((level) => {
      const original = win.console[level];
      win.console[level] = (...args) => { problems.push(args.join(' ')); original.apply(win.console, args); };
    });
  });
});
afterEach(() => { expect(problems, 'console errors and warnings').to.deep.equal([]); });

// The app's own module instance (Vite serves edited files under a new URL).
function load(win, path) {
  const url = win.performance.getEntriesByType('resource').map((e) => e.name).reverse().find((name) => new URL(name).pathname === path) ?? path;
  return new win.Function('url', 'return import(url)')(url);
}
// Records every resend request the page makes, then lets it through.
function recordResends() {
  cy.window().then(async (win) => {
    const { authApi } = await load(win, '/src/services/api/auth.js');
    const original = authApi.resendVerification;
    authApi.resendVerification = (email) => { sent.push(email); return original(email); };
  });
}
function visit(path) {
  cy.visit(path, { onBeforeLoad(win) { win.localStorage.setItem('syncspace.mock.auto', 'off'); win.localStorage.setItem('syncspace.mock.refresh', 'none'); } });
}
// An unusable link is found out only once a password is chosen (the server checks the password first).
const expiredPage = () => { choosePassword('correct-horse-battery-9'); cy.contains('h1', 'Link expired'); };

describe('Verify page: resending the link', () => {
  it('keeps the mock behaviour: a verify-<email> link knows its address', () => {
    visit('/verify?token=verify-nobody@team3.dev');
    expiredPage();
    recordResends();
    cy.get('input[type=email]').should('not.exist');
    cy.contains('button', 'Send a new link').click();
    cy.contains('button', /Resend in 0:(59|58)/).should('be.disabled');
    cy.wrap(sent).should('deep.equal', ['nobody@team3.dev']);
  });

  it('asks for an address on a real link, and never shows the token', () => {
    visit(`/verify?token=${REAL_LIKE_TOKEN}`);
    expiredPage();
    cy.contains('[role=alert]', 'This link has expired.');
    cy.contains('label', 'Your email');
    cy.get('input[type=email]').should('have.value', '');
    cy.contains('button', 'Send a new link').should('be.enabled');
    cy.get('body').should('not.contain.text', REAL_LIKE_TOKEN);
  });

  it('sends a valid address, starts the cooldown and hides the old message', () => {
    visit(`/verify?token=${REAL_LIKE_TOKEN}`);
    expiredPage();
    recordResends();
    cy.get('input[type=email]').type('  mimansa@team3.dev ');
    cy.contains('button', 'Send a new link').click();
    cy.contains('button', /Resend in 0:(59|58)/).should('be.disabled');
    cy.wrap(sent).should('deep.equal', ['mimansa@team3.dev']);
    cy.contains('This link has expired.').should('not.exist');
  });

  it('sends nothing while the address is invalid, and says why', () => {
    visit(`/verify?token=${REAL_LIKE_TOKEN}`);
    expiredPage();
    recordResends();
    cy.contains('button', 'Send a new link').click();
    cy.contains('Use a full address, like name@company.com');
    cy.get('input[type=email]').type('mimansa@team3');
    cy.contains('button', 'Send a new link').click();
    cy.contains('Use a full address, like name@company.com');
    cy.get('input[type=email]').should('have.attr', 'aria-invalid', 'true');
    cy.wait(400);
    cy.wrap(sent).should('deep.equal', []);
    cy.get('input[type=email]').clear().type('mimansa@team3.dev');
    cy.contains('Use a full address').should('not.exist');
  });

  it('shows the error when the request fails, and allows another try', () => {
    visit(`/verify?token=${REAL_LIKE_TOKEN}`);
    expiredPage();
    recordResends();
    cy.window().then(async (win) => (await load(win, '/src/mocks/control.js')).useMockControl.setState({ offline: true }));
    cy.get('input[type=email]').type('mimansa@team3.dev');
    cy.contains('button', 'Send a new link').click();
    cy.contains('[role=alert]', "Can't reach the server. Check your connection and try again.");
    cy.contains('button', 'Send a new link').should('be.enabled');
    cy.window().then(async (win) => (await load(win, '/src/mocks/control.js')).useMockControl.setState({ offline: false }));
    cy.contains('button', 'Send a new link').click();
    cy.contains('button', /Resend in 0:(59|58)/);
    cy.wrap(sent).should('deep.equal', ['mimansa@team3.dev', 'mimansa@team3.dev']);
  });

  it('uses the address from the sign-up redirect without asking', () => {
    visit('/verify?email=mimansa%40team3.dev');
    cy.contains('Check mimansa@team3.dev for a verification link');
    recordResends();
    cy.get('input[type=email]').should('not.exist');
    cy.contains('button', 'Resend email').click();
    cy.contains('button', /Resend in 0:(59|58)/);
    cy.wrap(sent).should('deep.equal', ['mimansa@team3.dev']);
  });

  it('asks for an address when the page has none at all', () => {
    visit('/verify');
    cy.contains('Check your inbox for a verification link');
    recordResends();
    cy.get('input[type=email]').type('mimansa@team3.dev');
    cy.contains('button', 'Resend email').click();
    cy.wrap(sent).should('deep.equal', ['mimansa@team3.dev']);
  });
});

describe('Verify page: unchanged behaviour', () => {
  it('still verifies a good link and offers Continue', () => {
    // A link works only once it has been sent, as on the server: sign up first (the mock's first
    // link for an address is "verify-<email>").
    visit('/signup');
    cy.get('input').eq(0).type('Verify Person');
    cy.get('input').eq(1).type('verify.person@team3.dev');
    cy.get('input').eq(2).type('correct-horse-battery-9');
    cy.contains('button', 'Create account').click();
    cy.location('pathname').should('eq', '/verify');
    visit('/verify?token=verify-verify.person@team3.dev');
    choosePassword('correct-horse-battery-9');
    cy.contains('h1', 'Email verified');
    cy.contains('button', 'Continue');
  });

  it('still shows an expired link as expired', () => {
    visit('/verify?token=verify-nobody@team3.dev');
    expiredPage();
    cy.contains('Verification links work for 24 hours.');
  });
});

// A verification link opens a form; the password chosen there finishes verifying (POST
// /auth/verify { token, password }). Opening the link alone verifies nothing.
function choosePassword(password) {
  cy.contains('h1', 'Choose a password');
  cy.get('input[type=password]').eq(0).type(password, { delay: 0 });
  cy.get('input[type=password]').eq(1).type(password, { delay: 0 });
  cy.contains('button', 'Verify email').click();
}
