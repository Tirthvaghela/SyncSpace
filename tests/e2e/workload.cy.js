// The board's Workload view (client/src/features/boards/WorkloadView.jsx) and the overdue count per
// board on Home, against the MOCK backend. Expected numbers are worked out here from the mock
// database, independently of the view.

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

function visit(path) {
  cy.visit(path, {
    onBeforeLoad(win) {
      win.localStorage.setItem('syncspace.mock.auto', 'off');
      win.localStorage.setItem('syncspace.mock.refresh', 'tv');
    },
  });
}
function load(win, path) {
  const url = win.performance.getEntriesByType('resource').map((e) => e.name).reverse().find((name) => new URL(name).pathname === path) ?? path;
  return new win.Function('url', 'return import(url)')(url);
}
// The mock database and the app's "today", for working out what the view should say.
const facts = () => cy.window().then({ timeout: 20000 }, async (win) => {
  const [{ readDb }, { todayISO, weekEndISO }] = await Promise.all([load(win, '/src/mocks/db.js'), load(win, '/src/lib/dates.js')]);
  return { db: readDb(), today: todayISO(), weekEnd: weekEndISO() };
});
function changeDb(change) {
  cy.window().then({ timeout: 20000 }, async (win) => {
    const db = await load(win, '/src/mocks/db.js');
    const data = db.readDb();
    change(data);
    db.writeDb(data);
  });
  cy.reload();
}
const row = (person) => cy.get(`[data-testid=workload] tr[data-person="${person}"]`);
const cells = (person) => row(person).find('td').then(($td) => [...$td].slice(1, 6).map((td) => td.textContent));

describe('Workload view', () => {
  it("counts each person's open, in-progress, overdue, due-soon and done cards, as the database has them", () => {
    visit('/b/sprint-4?view=workload');
    cy.contains('[role=tab]', 'Workload').should('have.attr', 'aria-selected', 'true');
    facts().then(({ db, today, weekEnd }) => {
      const stage = (card) => db.lists.find((l) => l.id === card.listId)?.stage;
      const cards = db.cards.filter((c) => c.boardId === 'sprint-4' && !db.lists.find((l) => l.id === c.listId)?.archived);
      const done = (c) => stage(c) === 'done';
      const expected = (pick) => {
        const mine = cards.filter(pick);
        const open = mine.filter((c) => !done(c));
        const overdue = open.filter((c) => c.dueDate && c.dueDate < today);
        return [open.length, open.filter((c) => ['progress', 'review'].includes(stage(c))).length, overdue.length,
          open.filter((c) => c.dueDate && c.dueDate >= today && c.dueDate <= weekEnd).length, mine.filter(done).length].map(String);
      };
      ['tv', 'pa', 'at', 'mp', 'mc'].forEach((id) => {
        if (cards.some((c) => c.assigneeIds.includes(id))) cells(id).should('deep.equal', expected((c) => c.assigneeIds.includes(id)));
      });
      if (cards.some((c) => !c.assigneeIds.length)) cells('unassigned').should('deep.equal', expected((c) => !c.assigneeIds.length));
      const open = cards.filter((c) => !done(c));
      cy.contains('[data-testid=workload] div', /^\d+Open cards$/).should('have.text', `${open.length}Open cards`);
      cy.contains('[data-testid=workload] div', /^\d+Overdue$/).should('have.text', `${open.filter((c) => c.dueDate && c.dueDate < today).length}Overdue`);
    });
    // Most open work first; the table is labelled for screen readers.
    cy.get('[data-testid=workload] table caption').should('contain', 'Open work per person');
    cy.get('[data-testid=workload] tbody th[scope=row]').should('have.length.greaterThan', 2);
  });

  it('"Show cards" filters the board to that person and opens the Table', () => {
    visit('/b/sprint-4?view=workload');
    row('pa').contains('button', 'Show cards').click();
    cy.contains('[role=tab]', 'Table').should('have.attr', 'aria-selected', 'true');
    cy.get('button[aria-label^="Show cards assigned to Priyanka"]').should('have.attr', 'aria-pressed', 'true');
    cy.get('table tbody tr').should('have.length.greaterThan', 0);
  });

  it('flags a heavy load and counts only the cards the filters show', () => {
    visit('/b/sprint-4?view=workload');
    // Give Mimansa every open card in To do and In progress.
    changeDb((db) => db.cards.filter((c) => ['todo', 'doing'].includes(c.listId)).forEach((c) => { c.assigneeIds = ['mp']; }));
    row('mp').should('contain', 'Heavy load');
    row('tv').should('not.contain', 'Heavy load');
    cy.contains('button', 'Due this week').click();
    cy.get('[data-testid=workload] caption').should('contain', 'counting only the cards the filters show');
  });

  it('can be saved as a view and remembered', () => {
    visit('/b/sprint-4');
    cy.contains('[role=tab]', 'Workload').click();
    cy.location('search').should('equal', '?view=workload');
    visit('/b/sprint-4');
    cy.contains('[role=tab]', 'Workload').should('have.attr', 'aria-selected', 'true');
  });
});

describe('Overdue per board on Home', () => {
  it("shows each board's overdue count, as the database has it", () => {
    visit('/home');
    facts().then(({ db, today }) => {
      const overdue = db.cards.filter((c) => c.boardId === 'sprint-4' && c.dueDate && c.dueDate < today
        && db.lists.find((l) => l.id === c.listId)?.stage !== 'done').length;
      expect(overdue, 'the seed has overdue cards').to.be.greaterThan(0);
      cy.contains('a[href="/b/sprint-4"]', `${overdue} overdue`);
    });
  });

  it('shows nothing when nothing is overdue', () => {
    visit('/home');
    changeDb((db) => db.cards.forEach((c) => { c.dueDate = null; }));
    cy.get('a[href="/b/sprint-4"]').should('be.visible').and('not.contain', 'overdue');
  });
});
