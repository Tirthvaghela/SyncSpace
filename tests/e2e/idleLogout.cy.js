// Signing out after 20 minutes without activity, against the MOCK backend, which follows the server
// (client/src/services/idle.js, client/src/mocks/handlers/auth.js; the server's own rules are
// tested in server/tests/api/idleTimeout.test.js). The page's clock (Date and setInterval) is
// controlled with cy.clock and moved with cy.tick; request latency still runs in real time.
const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 1, 9, 0, 0);
const NOTICE = 'You were logged out due to inactivity.';
const SHARED = 'syncspace.lastActivity';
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

// Signed in as the mock's default person, at START, with `before(win)` run before the app starts.
function open(path = '/home', before = () => {}) {
  cy.clock(START, ['Date', 'setInterval', 'clearInterval']);
  cy.visit(path, {
    onBeforeLoad(win) {
      win.localStorage.setItem('syncspace.mock.auto', 'off');
      before(win);
    },
  });
  cy.location('pathname').should('eq', path);
  cy.get('[aria-label^="Account"]').should('be.visible');
}
const db = (win) => JSON.parse(win.localStorage.getItem('syncspace.mock.db.v1'));
const mySession = (win) => db(win).sessions.find((s) => s.id === win.localStorage.getItem('syncspace.mock.session'));
const shared = () => cy.window().then((win) => Number(win.localStorage.getItem(SHARED)));
// Minutes pass with nobody touching anything. Several small steps, so the 5-second check runs.
const idleFor = (minutes) => { for (let i = 0; i < minutes; i += 1) cy.tick(MINUTE); };
const signedOutForInactivity = () => {
  cy.location('pathname').should('eq', '/login');
  cy.contains('[role=status]', NOTICE);
};
const stillSignedIn = () => {
  cy.location('pathname').should('not.eq', '/login');
  cy.get('[aria-label^="Account"]').should('be.visible');
};
// The person moves the mouse and presses a key, as real input does.
const act = () => {
  cy.get('body').trigger('pointermove', { clientX: 40, clientY: 40 });
  cy.get('body').trigger('keydown', { key: 'Shift' });
};

describe('signing out after 20 minutes without activity', () => {
  it('1. signs out after 20 minutes with nothing done, and says why', () => {
    open();
    idleFor(19);
    stillSignedIn();
    idleFor(1);
    signedOutForInactivity();
    cy.window().then((win) => expect(mySession(win).revoked, 'the sign-in was ended on the server').to.equal(true));
  });

  it('2. activity before the timeout starts it again, and is reported to the server', () => {
    open();
    idleFor(15);
    act();
    cy.window().then((win) => {
      expect(Number(win.localStorage.getItem(SHARED))).to.equal(START + 15 * MINUTE);
    });
    cy.window().its('localStorage').should((ls) => {
      const session = JSON.parse(ls.getItem('syncspace.mock.db.v1')).sessions.find((s) => s.id === ls.getItem('syncspace.mock.session'));
      expect(session.lastUserActivityAt).to.equal(START + 15 * MINUTE);
    });
    idleFor(19);
    stillSignedIn(); // 34 minutes after sign-in, 19 after the activity
    idleFor(1);
    signedOutForInactivity();
  });

  it('3–4. requests the app makes by itself (loading, refreshing the token) never count', () => {
    open();
    idleFor(10);
    cy.window().then(async (win) => {
      const load = (path) => new win.Function('url', 'return import(url)')(win.performance.getEntriesByType('resource').map((e) => e.name).reverse().find((n) => new URL(n).pathname === path) ?? path);
      const { useWorkspaceStore } = await load('/src/stores/workspaceStore.js');
      const { useNotificationStore } = await load('/src/stores/notificationStore.js');
      const { refreshSession } = await load('/src/services/api/http.js');
      await useWorkspaceStore.getState().load();
      await useNotificationStore.getState().load();
      await refreshSession();
    });
    shared().should('equal', START);
    cy.window().then((win) => expect(mySession(win).lastUserActivityAt).to.equal(START));
    idleFor(10);
    signedOutForInactivity();
  });

  it('5. a reload does not start the time again: it continues from the last activity', () => {
    open('/home', (win) => win.localStorage.setItem(SHARED, String(START - 15 * MINUTE)));
    idleFor(4);
    stillSignedIn();
    idleFor(1);
    signedOutForInactivity();
  });

  it('6–7. a sign-in the server already ended for inactivity is refused on reload, with the reason, and nothing retries', () => {
    open();
    // The server's record: the last activity 21 minutes ago, while this browser thinks it was just used.
    cy.window().then((win) => {
      const data = db(win);
      data.sessions.find((x) => x.id === win.localStorage.getItem('syncspace.mock.session')).lastUserActivityAt = START - 21 * MINUTE;
      win.localStorage.setItem('syncspace.mock.db.v1', JSON.stringify(data));
    });
    cy.reload();
    signedOutForInactivity();
    cy.window().then((win) => {
      expect(win.localStorage.getItem('syncspace.mock.refresh')).to.equal('none'); // the cookie is cleared
      expect(db(win).sessions.find((x) => x.lastUserActivityAt === START - 21 * MINUTE).revoked).to.equal(true);
    });
    cy.wait(800); // nothing tries again
    cy.location('pathname').should('eq', '/login');
    cy.contains('[role=status]', NOTICE);
  });

  it('9. activity in another tab of this browser keeps this one signed in', () => {
    open();
    idleFor(15);
    // Another tab writes the shared time when the person works there.
    cy.window().then((win) => win.localStorage.setItem(SHARED, String(win.Date.now())));
    idleFor(19);
    stillSignedIn();
    idleFor(1);
    signedOutForInactivity();
  });

  it('10. a tab nobody uses reports nothing to the server', () => {
    open();
    idleFor(19);
    cy.window().then((win) => expect(mySession(win).lastUserActivityAt).to.equal(START));
    stillSignedIn();
  });

  it('11. logging out by hand still works, and stops the watch: no inactivity message later', () => {
    open();
    idleFor(2);
    cy.get('[aria-label^="Account"]').click();
    cy.contains('button', 'Log out').click();
    cy.location('pathname').should('eq', '/login');
    cy.contains(NOTICE).should('not.exist');
    shared().should('equal', START + 2 * MINUTE); // the clicks on the menu were activity
    idleFor(1);
    act(); // input after signing out is not tracked any more
    shared().should('equal', START + 2 * MINUTE);
    idleFor(25);
    cy.contains(NOTICE).should('not.exist');
  });

  it('signing in again after an inactivity sign-out starts a new time', () => {
    open();
    idleFor(20);
    signedOutForInactivity();
    cy.get('input[type=email]').type('mimansa@team3.dev');
    cy.get('input[type=password]').type('syncspace-demo');
    cy.contains('button', /^Log in$/).click();
    cy.location('pathname').should('eq', '/home');
    shared().should('equal', START + 20 * MINUTE);
    idleFor(19);
    stillSignedIn();
  });
});
