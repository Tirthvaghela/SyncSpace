// "You're offline" means the server could not be reached, not that the real-time socket is
// down. Against the mock backend, with simulated teammates switched off.
let problems;

beforeEach(() => {
  problems = [];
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
const home = () => {
  cy.visit('/home', { onBeforeLoad(win) { win.localStorage.setItem('syncspace.mock.auto', 'off'); } });
  cy.contains('h2', /my next up/i);
};
const openBoardsPage = () => cy.get('nav a[href="/boards"]').first().click();

describe('Screen errors', () => {
  it('shows the server\'s error, not "offline", when the socket is down but the server answered', () => {
    home();
    cy.window().then(async (win) => {
      const [{ boardsApi }, { ApiError }, { useUiStore }] = await Promise.all([
        load(win, '/src/services/api/boards.js'), load(win, '/src/services/api/http.js'), load(win, '/src/stores/uiStore.js'),
      ]);
      useUiStore.getState().setConnection('reconnecting'); // the real-time socket is down
      useUiStore.getState().setServerReachable(true); // but the last request got an answer
      boardsApi.list = () => Promise.reject(new ApiError(404, 'Route not found: GET /boards'));
    });
    openBoardsPage();
    cy.contains('[role=alert] h2', 'Something went wrong');
    cy.contains('[role=alert]', 'Route not found: GET /boards');
    cy.contains("You're offline").should('not.exist');
  });

  it('still says "offline" when the server cannot be reached', () => {
    home();
    cy.window().then(async (win) => (await load(win, '/src/mocks/control.js')).useMockControl.setState({ offline: true }));
    openBoardsPage();
    cy.contains('[role=alert] h2', "You're offline");
    cy.contains('This page hasn\'t been loaded yet.');
    // Back online: the next answer clears it.
    cy.window().then(async (win) => (await load(win, '/src/mocks/control.js')).useMockControl.setState({ offline: false }));
    cy.contains('[role=alert] button', 'Try again').click();
    cy.contains('h1', 'Boards');
    cy.get('[role=alert] h2').should('not.exist');
  });
});
