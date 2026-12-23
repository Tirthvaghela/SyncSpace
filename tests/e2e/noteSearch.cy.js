// Notes in the command palette's search (Phase 20) against the MOCK backend, which answers as the
// server does (client/src/mocks/handlers/search.js; server: server/src/services/searchService.js):
// a Notes group with snippets that opens the note, Viewers seeing only shared boards' notes, empty
// and error states, and the mock's cursor behaving like the server's signed one.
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

function visit(path, { user = 'tv' } = {}) {
  cy.visit(path, {
    onBeforeLoad(win) {
      win.performance.setResourceTimingBufferSize(2000);
      win.localStorage.setItem('syncspace.mock.auto', 'off');
      win.localStorage.setItem('syncspace.mock.refresh', user);
    },
  });
}
function app(fn) {
  return cy.window().then({ timeout: 20000 }, async (win) => {
    const loaded = win.performance.getEntriesByType('resource').map((entry) => entry.name).reverse();
    const load = (path) => new win.Function('url', 'return import(url)')(loaded.find((name) => new URL(name).pathname === path) ?? path);
    const m = { db: await load('/src/mocks/db.js'), server: await load('/src/mocks/server.js'), control: await load('/src/mocks/control.js') };
    m.read = () => m.db.readDb();
    m.write = (db) => m.db.writeDb(db);
    // A search as `userId`: the answer, or { status, message } when refused.
    m.search = (userId, query) => {
      try {
        return m.server.handle({ method: 'GET', path: `/search?${new URLSearchParams(query)}`, userId, simulated: true });
      } catch (error) {
        return { status: error.status, message: error.message };
      }
    };
    return fn(m);
  });
}
const note = (id, boardId, title, text) => ({ id, boardId, title, text, createdBy: 'tv', updatedBy: 'tv', createdAt: '2026-12-01T09:00:00', updatedAt: '2026-12-01T09:00:00' });
// Sprint 4 (shared with Viewers) and a private Hiring board, each with a note.
function seedNotes() {
  app((m) => {
    const db = m.read();
    db.boards.push({ id: 'hiring', workspaceId: 'team-3', name: 'Hiring', startDate: null, endDate: null, version: 1, sharedWithGuests: false });
    db.notes = [
      note('n-retro', 'sprint-4', 'Sprint retro', 'We agreed to add a websocket heartbeat before the demo.'),
      note('n-loop', 'hiring', 'Interview loop', 'Websocket question for the backend round.'),
      ...Array.from({ length: 7 }, (_, i) => note(`n-plan-${i}`, 'sprint-4', `Planning ${i}`, 'capacity planning')),
    ];
    m.write(db);
  });
}
const palette = (text) => {
  cy.get('button[aria-label="Search, jump to, or run a command"]').click();
  cy.get('[role=dialog] input[role=combobox]').type(text);
};

describe('Notes in search (mock backend)', () => {
  it('shows a Notes group with the snippet and board, and opens the note', () => {
    visit('/home');
    seedNotes();
    cy.reload();
    palette('websocket');
    cy.contains('[role=presentation]', 'Notes').should('exist');
    cy.contains('[role=option]', 'Sprint retro').should('contain.text', 'We agreed to add a websocket heartbeat before the demo.').and('contain.text', 'Sprint 4 · Real-time core');
    cy.contains('[role=option]', 'Interview loop').should('contain.text', 'Hiring');
    cy.contains('[role=option]', 'Sprint retro').click();
    cy.location('pathname').should('eq', '/notes/n-retro');
    cy.get('input[aria-label=Title]').should('have.value', 'Sprint retro');
  });

  it('the open board\'s cards still match at once, and cards, comments and notes appear together', () => {
    visit('/b/sprint-4');
    seedNotes();
    app((m) => { const db = m.read(); db.notes.push(note('n-rot', 'sprint-4', 'Rotation runbook', 'Token rotation steps')); m.write(db); });
    palette('rotation');
    // The board's own card is there before the server answers.
    cy.contains('[role=option]', 'Refresh-token rotation with httpOnly cookie');
    cy.contains('[role=option]', 'Rotation runbook').should('contain.text', 'Token rotation steps');
    cy.get('[role=presentation]').should('contain.text', 'Cards').and('contain.text', 'Notes');
  });

  it('a Viewer finds notes only on boards shared with them', () => {
    visit('/home');
    seedNotes();
    app((m) => { const db = m.read(); db.memberships.find((x) => x.userId === 'mp').role = 'viewer'; m.write(db); });
    visit('/home', { user: 'mp' });
    palette('websocket');
    cy.contains('[role=option]', 'Sprint retro');
    cy.contains('[role=option]', 'Interview loop').should('not.exist');
    app((m) => {
      const { notes } = m.search('mp', { q: 'websocket', type: 'notes' });
      expect(notes.items.map((n) => n.id)).to.deep.equal(['n-retro']);
    });
  });

  it('says when nothing matches, and shows a failure with Try again', () => {
    visit('/home');
    seedNotes();
    cy.reload();
    palette('zebracorn');
    cy.contains('[role=status]', 'Nothing matches "zebracorn"').should('be.visible');
    cy.get('[role=dialog] input[role=combobox]').clear();
    app((m) => m.control.useMockControl.setState({ offline: true }));
    cy.get('[role=dialog] input[role=combobox]').type('websocket');
    cy.contains('[role=alert]', "Couldn't search all boards.").should('be.visible');
    cy.contains('[role=option]', 'Sprint retro').should('not.exist');
    app((m) => m.control.useMockControl.setState({ offline: false }));
    cy.contains('[role=alert] button', 'Try again').click();
    cy.contains('[role=option]', 'Sprint retro').should('be.visible');
    cy.get('[role=alert]').should('not.exist');
  });

  it('answers and pages as the server does: the same shape, and a cursor bound to the search', () => {
    visit('/home');
    seedNotes();
    app((m) => {
      const all = m.search('tv', { q: 'websocket' });
      expect(Object.keys(all)).to.deep.equal(['cards', 'comments', 'notes']);
      expect(Object.keys(all.notes.items[0]).sort()).to.deep.equal(['boardId', 'boardName', 'highlights', 'id', 'match', 'snippet', 'title', 'updatedAt']);
      expect(all.notes.items[0]).to.include({ match: 'text', boardId: 'sprint-4' });
      const [[from, to]] = all.notes.items[0].highlights;
      expect(all.notes.items[0].snippet.slice(from, to)).to.equal('websocket');

      const first = m.search('tv', { q: 'planning', type: 'notes', limit: '3' });
      expect(first.notes.items).to.have.length(3);
      const { next } = first.notes;
      expect(next).to.match(/^[\w-]+\.[a-f0-9]{16}$/);
      expect(next).not.to.contain('planning');
      const seen = [...first.notes.items];
      let cursor = next;
      while (cursor) {
        const page = m.search('tv', { q: 'planning', type: 'notes', limit: '3', cursor });
        seen.push(...page.notes.items);
        cursor = page.notes.next;
      }
      expect(new Set(seen.map((n) => n.id)).size).to.equal(7);

      const expired = { status: 400, message: 'This search has expired. Search again.' };
      const [body, signature] = next.split('.');
      expect(m.search('tv', { q: 'planning', type: 'notes', limit: '3', cursor: `${body}x.${signature}` })).to.deep.equal(expired);
      expect(m.search('mp', { q: 'planning', type: 'notes', limit: '3', cursor: next })).to.deep.equal(expired);
      expect(m.search('tv', { q: 'planning capacity', type: 'notes', limit: '3', cursor: next })).to.deep.equal(expired);
      expect(m.search('tv', { q: 'planning', type: 'cards', limit: '3', cursor: next })).to.deep.equal(expired);
      expect(m.search('tv', { q: 'planning', type: 'notes', limit: '4', cursor: next })).to.deep.equal(expired);
      expect(m.search('tv', { q: 'planning', type: 'all', limit: '3', cursor: next })).to.deep.equal(expired);
      expect(m.search('tv', { q: 'planning', type: 'files' })).to.deep.equal({ status: 400, message: 'Choose cards, comments, notes or all.' });
    });
  });
});
