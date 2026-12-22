// Onboarding step 1 (Workspace), against the mock backend.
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

function visit(path) {
  cy.visit(path, { onBeforeLoad(win) { win.localStorage.setItem('syncspace.mock.auto', 'off'); win.localStorage.setItem('syncspace.mock.refresh', 'none'); } });
}
// The app's own module instance (Vite serves edited files under a new URL).
function load(win, path) {
  const url = win.performance.getEntriesByType('resource').map((e) => e.name).reverse().find((name) => new URL(name).pathname === path) ?? path;
  return new win.Function('url', 'return import(url)')(url);
}
// A new, verified person on step 1.
function onboarding(email) {
  visit('/signup');
  cy.get('input').eq(0).type('New Person');
  cy.get('input').eq(1).type(email);
  cy.get('input').eq(2).type('long-enough-1');
  cy.contains('button', 'Create account').click();
  cy.contains(`Check ${email} for a verification link`);
  visit(`/verify?token=verify-${email}`);
  choosePassword('long-enough-1');
  cy.contains('button', 'Continue').click();
  cy.location('pathname').should('eq', '/onboarding');
  cy.window().then(async (win) => {
    const { workspacesApi } = await load(win, '/src/services/api/workspaces.js');
    const original = workspacesApi.create;
    workspacesApi.create = (body) => { sent.push(body); return original(body); };
  });
}
const nameField = () => cy.contains('label', 'Workspace name').parent().next('input');

describe('Onboarding: creating the workspace', () => {
  it('sends one request when the form is submitted twice at once', () => {
    onboarding('double.submit@weintern.example');
    nameField().type('Night Shift');
    cy.get('main form').then(($form) => { $form[0].requestSubmit(); $form[0].requestSubmit(); });
    cy.contains('h1', "Who's working");
    cy.get('[role=alert]').should('not.exist');
    cy.wrap(sent).should('deep.equal', [{ name: 'Night Shift', slug: 'night-shift' }]);
  });

  it('shows a failed request and lets the person try again', () => {
    onboarding('try.again@weintern.example');
    cy.window().then(async (win) => (await load(win, '/src/mocks/control.js')).useMockControl.setState({ offline: true }));
    nameField().type('Night Shift');
    cy.contains('button', 'Create workspace').click();
    cy.contains('[role=alert]', "Can't reach the server. Check your connection and try again.");
    cy.contains('h1', 'Name your workspace');
    cy.window().then(async (win) => (await load(win, '/src/mocks/control.js')).useMockControl.setState({ offline: false }));
    cy.contains('button', 'Create workspace').click();
    cy.contains('h1', "Who's working");
    cy.wrap(sent).should('have.length', 2);
  });

  it('sends nothing while the name is empty or the URL is invalid', () => {
    onboarding('invalid.input@weintern.example');
    nameField().type('x').clear().blur();
    cy.contains('Name your workspace');
    cy.contains('button', 'Create workspace').should('be.disabled');
    nameField().type('Night Shift');
    cy.contains('label', 'Workspace URL').parent().next('input').clear().type('Bad URL!').blur();
    cy.contains('Use lowercase letters, numbers and single hyphens');
    cy.contains('button', 'Create workspace').should('be.disabled');
    cy.get('main form').then(($form) => { $form[0].requestSubmit(); });
    cy.wait(400);
    cy.wrap(sent).should('deep.equal', []);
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
