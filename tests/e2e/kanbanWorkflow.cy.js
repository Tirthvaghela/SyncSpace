// The Kanban workflow on the board, against the MOCK backend, which follows the server
// (server/src/services/cardService.js moveCard; server/tests/api/cardWorkflow.test.js): cards move
// forward and back between lists by dragging; a card entering Done shows when it was completed, and
// one leaving Done is reopened; the history says which way it went; a teammate's move arrives live.
// Sprint 4's lists: Backlog, To do (todo), In progress (doing), Review, Done.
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

function visit(path, { role } = {}) {
  cy.visit(path, {
    onBeforeLoad(win) {
      win.performance.setResourceTimingBufferSize(2000);
      win.localStorage.setItem('syncspace.mock.auto', 'off');
      if (role) win.sessionStorage.setItem('syncspace.mock.role', role);
    },
  });
}
const board = (options) => { visit('/b/sprint-4', options); cy.contains('[data-list-id]', 'To do').should('be.visible'); };
const card = (id) => cy.get(`[data-card-id="${id}"]`);
const list = (id) => cy.get(`[data-list-id="${id}"]`);
const inList = (id, listId) => list(listId).find(`[data-card-id="${id}"]`).should('exist');
const saved = (id) => card(id).contains('Saving').should('not.exist');
const dev = (name) => cy.get('aside[aria-label="Developer panel"]').contains('button', name).click();
const doneCount = () => cy.contains(/\d+ of \d+ done/i).invoke('text').then((t) => Number(/(\d+) of/.exec(t)[1]));
function app(fn) {
  return cy.window().then({ timeout: 20000 }, async (win) => {
    const loaded = win.performance.getEntriesByType('resource').map((e) => e.name).reverse();
    const load = (path) => new win.Function('url', 'return import(url)')(loaded.find((n) => new URL(n).pathname === path) ?? path);
    const m = { db: await load('/src/mocks/db.js'), server: await load('/src/mocks/server.js') };
    m.read = () => m.db.readDb();
    m.as = (userId, method, path, body = {}) => m.server.handle({ method, path, userId, simulated: true, body: { clientMutationId: `m_cy_${Math.random().toString(36).slice(2)}`, ...body } });
    return fn(m);
  });
}
// cy.trigger() builds plain events that dnd-kit's sensors ignore, so send real event types (coreFlow.cy.js).
function drag(id, listId) {
  card(id).should('be.visible');
  cy.window().then(async (win) => {
    const { document: doc } = win;
    const from = doc.querySelector(`[data-card-id="${id}"]`).getBoundingClientRect();
    const to = doc.querySelector(`[data-list-id="${listId}"]`).getBoundingClientRect();
    const start = [from.left + 20, from.top + 20];
    const end = [to.left + to.width / 2, to.top + 70];
    const fire = async (target, type, [clientX, clientY]) => {
      target.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY }));
      await new Promise((resolve) => { win.setTimeout(resolve, 60); });
    };
    await fire(doc.querySelector(`[data-card-id="${id}"]`), 'mousedown', start);
    await fire(doc, 'mousemove', [start[0] + 12, start[1]]);
    await fire(doc, 'mousemove', end);
    await fire(doc, 'mousemove', [end[0] + 2, end[1]]);
    await fire(doc, 'mouseup', end);
  });
}
const history = (id) => {
  visit(`/b/sprint-4/c/${id}`);
  return cy.get('[data-testid=card-pane]').should('be.visible');
};

describe('Kanban workflow', () => {
  it('moves a card back to an earlier list, keeps it after a reload, and the history says "back"', () => {
    board();
    drag('TND-150', 'doing'); // Review → In progress: changes requested
    inList('TND-150', 'doing');
    saved('TND-150');
    cy.reload();
    inList('TND-150', 'doing');
    history('TND-150').should('contain.text', 'moved TND-150 from Review back to In progress');
  });

  it('a card entering Done shows when it was completed; reopening it clears that and counts it out', () => {
    board();
    doneCount().then((before) => {
      drag('TND-145', 'done');
      inList('TND-145', 'done');
      saved('TND-145');
      doneCount().should('equal', before + 1);
      app((m) => expect(m.read().cards.find((c) => c.id === 'TND-145').completedAt).to.be.a('string'));
      history('TND-145');
      cy.get('[data-testid=card-completed]').should('contain.text', 'Completed');

      board();
      drag('TND-145', 'review'); // Done → Review: reopened for another review
      inList('TND-145', 'review');
      saved('TND-145');
      doneCount().should('equal', before);
      app((m) => expect(m.read().cards.find((c) => c.id === 'TND-145').completedAt).to.equal(null));
      history('TND-145').should('contain.text', 'reopened TND-145, moving it from Done back to Review');
      cy.get('[data-testid=card-completed]').should('not.exist');
    });
  });

  it('Done → In progress reopens too, with the card\'s details intact', () => {
    board();
    app((m) => cy.wrap(m.read().cards.find((c) => c.id === 'TND-121')).as('before'));
    drag('TND-121', 'doing');
    inList('TND-121', 'doing');
    saved('TND-121');
    cy.get('@before').then((before) => app((m) => {
      const after = m.read().cards.find((c) => c.id === 'TND-121');
      for (const key of ['title', 'description', 'labels', 'priority', 'dueDate', 'assigneeIds', 'dependencyIds', 'checklist']) expect(after[key], key).to.deep.equal(before[key]);
    }));
    history('TND-121').should('contain.text', 'reopened TND-121, moving it from Done back to In progress');
  });

  it('a rejected backward move goes back where it was, and Retry completes it', () => {
    board();
    cy.contains('button', 'DEV ONLY').click();
    dev('Reject next move');
    drag('TND-150', 'todo');
    cy.contains('[role=status]', "so it's back in Review");
    inList('TND-150', 'review');
    cy.contains('[role=status]', 'back in Review').contains('button', 'Retry').click();
    inList('TND-150', 'todo');
  });

  it('a teammate\'s move, forward or back, arrives without a reload, with the counts', () => {
    board();
    doneCount().then((before) => {
      app((m) => { m.as('at', 'PATCH', '/cards/TND-150/move', { listId: 'done', position: 99 }); });
      inList('TND-150', 'done');
      doneCount().should('equal', before + 1);
      app((m) => { m.as('at', 'PATCH', '/cards/TND-150/move', { listId: 'doing', position: 99 }); });
      inList('TND-150', 'doing');
      doneCount().should('equal', before);
    });
  });

  it('a Viewer cannot move cards: dragging does nothing and nothing is sent', () => {
    board({ role: 'viewer' });
    app((m) => cy.wrap(m.read().cards.find((c) => c.id === 'TND-119').listId).as('was'));
    drag('TND-119', 'review');
    cy.wait(500);
    inList('TND-119', 'done');
    cy.get('@was').then((was) => app((m) => expect(m.read().cards.find((c) => c.id === 'TND-119').listId).to.equal(was)));
  });
});
