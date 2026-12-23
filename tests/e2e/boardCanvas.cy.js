// Board page regressions, against the mock backend with simulated teammates switched off:
// opening a list to add a card must not loop, collapsing stays manual and remembered, and
// writes go out over HTTP when the server offers no real-time socket.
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

function load(win, path) {
  const url = win.performance.getEntriesByType('resource').map((e) => e.name).reverse().find((name) => new URL(name).pathname === path) ?? path;
  return new win.Function('url', 'return import(url)')(url);
}
function open(path, { clearCollapsed = true } = {}) {
  cy.visit(path, {
    onBeforeLoad(win) {
      win.localStorage.setItem('syncspace.mock.auto', 'off');
      if (clearCollapsed) win.localStorage.removeItem('syncspace.collapsed.sprint-4');
    },
  });
  cy.contains('[data-list-id]', 'To do').should('be.visible');
}
const ui = (fn) => cy.window().then(async (win) => fn((await load(win, '/src/stores/uiStore.js')).useUiStore));
// Records every card the page sends to the server, then lets it through.
const recordCreates = () => cy.window().then(async (win) => {
  const { cardsApi } = await load(win, '/src/services/api/cards.js');
  const original = cardsApi.create;
  cardsApi.create = (boardId, body) => { sent.push(body.title); return original(boardId, body); };
});
const addCard = (title) => cy.get('textarea[aria-label="Card title"]').type(`${title}{enter}`);

describe('Board canvas', () => {
  it('opens a collapsed list for ?add= once, without an update loop, and clears the parameter', () => {
    open('/b/sprint-4?add=backlog'); // Backlog starts collapsed in the seed
    cy.get('section[data-list-id="backlog"]').should('be.visible');
    cy.get('textarea[aria-label="Card title"]').should('be.visible');
    cy.location('search').should('eq', '');
    cy.wait(500);
    // problems (checked after each test) would hold "Maximum update depth exceeded".
  });

  it('opens an already expanded list for ?add= without changing anything else', () => {
    open('/b/sprint-4?add=todo');
    cy.get('section[data-list-id="todo"] textarea[aria-label="Card title"]').should('be.visible');
    cy.get('button[data-list-id="backlog"][aria-expanded="false"]').should('exist'); // still collapsed
    cy.location('search').should('eq', '');
  });

  it('collapses and expands lists by hand, and remembers it after a reload', () => {
    open('/b/sprint-4');
    cy.get('button[aria-label="Collapse To do"]').click();
    cy.get('button[data-list-id="todo"][aria-expanded="false"]').should('exist');
    cy.get('button[data-list-id="backlog"]').click(); // expand Backlog
    cy.get('section[data-list-id="backlog"]').should('be.visible');
    open('/b/sprint-4', { clearCollapsed: false });
    cy.get('button[data-list-id="todo"][aria-expanded="false"]').should('exist');
    cy.get('section[data-list-id="backlog"]').should('be.visible');
    cy.get('button[data-list-id="todo"]').click();
    cy.get('section[data-list-id="todo"]').should('be.visible');
  });
});

describe('Writes without real-time', () => {
  it('sends writes over HTTP when the server offers no real-time, and says so in the top bar', () => {
    open('/b/sprint-4?add=todo');
    recordCreates();
    ui((store) => store.getState().setConnection('unavailable'));
    cy.get('[data-testid=connection]').should('contain.text', 'Live updates off');
    cy.get('[role=status]').contains('Reconnecting').should('not.exist');
    addCard('Sent without a socket');
    cy.wrap(sent).should('deep.equal', ['Sent without a socket']);
    cy.contains('[data-card-id]', 'Sent without a socket').should('not.contain.text', 'Saving');
    cy.contains('Offline, change queued').should('not.exist');
  });

  it('still queues writes while a real-time connection is being re-established', () => {
    open('/b/sprint-4?add=todo');
    recordCreates();
    ui((store) => store.getState().setConnection('reconnecting'));
    addCard('Waits for the socket');
    cy.wait(800);
    cy.wrap(sent).should('deep.equal', []);
    // Becoming "unavailable" (no socket server) sends what was queued.
    ui((store) => store.getState().setConnection('unavailable'));
    cy.wrap(sent).should('deep.equal', ['Waits for the socket']);
  });
});
