// The Live Notes redesign (client/src/features/notes) against the MOCK backend: the Pages sidebar,
// the top bar and Focus mode, the last-edited line, "/" to insert blocks, card embeds from the
// note's own board, and the reconnect message. The mock keeps a note's document in this browser
// (client/src/mocks/notes.js); real syncing is tested against the server in server/tests.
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
    m.write = (d) => m.db.writeDb(d);
    m.set = (knobs) => m.control.useMockControl.setState(knobs);
    m.as = (userId, method, path, body = {}) => m.server.handle({ method, path, userId, simulated: true, body: { clientMutationId: `m_cy_${Math.random().toString(36).slice(2)}`, ...body } });
    return fn(m);
  });
}
const editor = () => cy.get('[role=textbox][aria-label=Note]');
const sidebar = () => cy.get('nav[aria-label=Pages]');
const group = (name) => sidebar().find(`section[aria-label="${name}"]`);
const status = () => cy.get('[data-note-status]');
const SPRINT = 'Sprint 4 · Real-time core';

// Two notes on Sprint 4, an empty board "Hiring", and the id of the first note.
function seedNotes() {
  visit('/home');
  return app((m) => {
    const db = m.read();
    db.boards.push({ id: 'hiring', workspaceId: 'team-3', name: 'Hiring', startDate: null, endDate: null, version: 1, sharedWithGuests: false, viewerIds: [] });
    m.write(db);
    const first = m.as('tv', 'POST', '/notes', { boardId: 'sprint-4', title: 'Reconnect strategy' }).note;
    m.as('at', 'POST', '/notes', { boardId: 'sprint-4', title: 'Socket event contract with a very long title that will not fit in the sidebar' });
    return first.id;
  });
}
const openNote = (id, options) => { visit(`/notes/${id}`, options); status().should('have.attr', 'data-note-status', 'saved'); };

describe('Live Notes redesign (mock backend)', () => {
  beforeEach(() => cy.viewport(1440, 900));

  it('lists pages by board in the sidebar, highlights the open page and collapses groups', () => {
    seedNotes().then((id) => openNote(id));
    group(SPRINT).within(() => {
      cy.contains('button', SPRINT).should('have.attr', 'aria-expanded', 'true').and('contain.text', '2');
      cy.get('a[aria-current=page]').should('have.text', 'Reconnect strategy');
      cy.contains('a', 'Socket event contract').should('have.attr', 'title').and('match', /very long title/);
      cy.contains('button', SPRINT).click().should('have.attr', 'aria-expanded', 'false');
      cy.get('a').should('not.exist');
      cy.contains('button', SPRINT).click();
    });
    group('Hiring').within(() => {
      cy.contains('button', 'Hiring').should('have.attr', 'aria-expanded', 'false').click();
      cy.contains('No pages yet').should('be.visible');
    });
    group(SPRINT).contains('a', 'Socket event contract').click();
    cy.location('pathname').should('match', /^\/notes\/[\w-]+$/);
    cy.get('input[aria-label=Title]').should('have.value', 'Socket event contract with a very long title that will not fit in the sidebar');
    group(SPRINT).find('a[aria-current=page]').should('contain.text', 'Socket event contract');
  });

  it('adds a page to a board and renames pages inline', () => {
    seedNotes().then((id) => openNote(id));
    cy.get('button[aria-label="Add a page to Hiring"]').click();
    cy.get('input[aria-label="New page in Hiring"]').type('Interview loop{enter}');
    cy.get('input[aria-label=Title]').should('have.value', 'Interview loop');
    group('Hiring').find('a[aria-current=page]').should('have.text', 'Interview loop');
    // Renaming the open page renames it in the editor too.
    group('Hiring').find('button[aria-label="Rename Interview loop"]').click({ force: true });
    cy.get('input[aria-label="Rename Interview loop"]').clear().type('Interview plan{enter}');
    group('Hiring').find('a[aria-current=page]').should('have.text', 'Interview plan');
    cy.get('input[aria-label=Title]').should('have.value', 'Interview plan');
    // Escape leaves a rename without saving.
    group(SPRINT).find('button[aria-label="Rename Reconnect strategy"]').click({ force: true });
    cy.get('input[aria-label="Rename Reconnect strategy"]').clear().type('Nope{esc}');
    group(SPRINT).contains('a', 'Reconnect strategy').should('exist');
  });

  it('shows the last editor from the server, then this tab\'s confirmed saves', () => {
    seedNotes().then((id) => {
      app((m) => { const db = m.read(); db.notes.find((n) => n.id === id).updatedBy = 'at'; m.write(db); });
      openNote(id);
    });
    cy.get('[data-testid=note-last-edited]').should('contain.text', 'Last edited by Aadarsh Tripathi ·');
    editor().click().type('A new line.');
    cy.contains('[role=status]', 'All changes saved');
    cy.get('[data-testid=note-last-edited]').should('have.text', 'Last change by you · just now');
  });

  it('opens Focus mode over everything else and leaves it with Escape', () => {
    seedNotes().then((id) => openNote(id));
    cy.contains('button', 'Focus').click();
    cy.get('[data-testid=note-focus]').should('be.visible').then(($el) => {
      const r = $el[0].getBoundingClientRect();
      expect([r.left, r.top, r.width, r.height]).to.deep.equal([0, 0, 1440, 900]);
    });
    cy.get('nav[aria-label=Pages]').should('not.exist');
    cy.contains('a', 'All notes').should('not.exist');
    cy.contains('button', 'Exit focus').should('have.attr', 'aria-pressed', 'true');
    editor().click().type('Typing in focus.');
    cy.contains('[role=status]', 'All changes saved');
    cy.get('body').type('{esc}');
    cy.get('[data-testid=note-focus]').should('not.exist');
    sidebar().should('be.visible');
    editor().should('contain.text', 'Typing in focus.');
  });

  it('inserts blocks from the slash menu, filtered by typing, with the keyboard', () => {
    seedNotes().then((id) => openNote(id));
    // The note starts with text: reloading a note whose first block is a list makes the editor
    // warn ("TextSelection endpoint…"), with or without this menu, a known issue reported separately.
    editor().click().type('Notes from the sync.{enter}/');
    cy.get('[data-testid=slash-menu] [role=option]').then(($o) => {
      expect([...$o].map((o) => o.textContent)).to.deep.equal(['Heading 1', 'Heading 2', 'Heading 3', 'Bulleted list', 'Numbered list', 'Code block', 'Quote', 'Card embed']);
    });
    cy.get('[data-testid=slash-menu]').should('not.contain.text', 'Table').and('not.contain.text', 'Task');
    editor().type('num');
    cy.get('[data-testid=slash-menu] [role=option]').should('have.length', 1).and('have.text', 'Numbered list');
    editor().type('{enter}First item');
    editor().find('ol li').should('have.text', 'First item');
    editor().should('not.contain.text', '/num');
    editor().type('{enter}{enter}/head');
    cy.get('[data-testid=slash-menu] [role=option][aria-selected=true]').should('have.text', 'Heading 1');
    editor().type('{downarrow}');
    cy.get('[data-testid=slash-menu] [role=option][aria-selected=true]').should('have.text', 'Heading 2');
    editor().type('{enter}On reconnect');
    editor().find('h2').should('have.text', 'On reconnect');
    // Escape closes the menu and keeps what was typed.
    editor().type('{enter}/quo{esc}');
    cy.get('[data-testid=slash-menu]').should('not.exist');
    editor().contains('p', /^\/quo$/).should('exist');
    // A "/" in the middle of text is just a slash.
    editor().type('{enter}a/b');
    cy.get('[data-testid=slash-menu]').should('not.exist');
    // Code block and quote.
    editor().type('{enter}/code{enter}const x = 1;');
    editor().find('pre code').should('have.text', 'const x = 1;');
    cy.contains('[role=status]', 'All changes saved');
    cy.reload();
    editor().find('h2').should('have.text', 'On reconnect');
    editor().find('ol li').should('have.text', 'First item');
  });

  it('embeds a card of this board, keeps it after a reload, and opens it', () => {
    seedNotes().then((id) => openNote(id));
    // Text first, as in the slash-menu test: a note starting with a non-text block warns on reload.
    editor().click().type('Related card:{enter}/card{enter}');
    cy.get('[role=dialog]').should('contain.text', 'Embed a card').within(() => {
      cy.get('ul[aria-label="Cards on this board"] li').should('have.length.greaterThan', 10);
      cy.get('input[aria-label="Find a card on this board"]').type('TND-142');
      cy.contains('button', 'Reconnect: rejoin room').click();
    });
    cy.get('[data-testid=card-embed][data-card-id="TND-142"]').should('contain.text', 'TND-142').and('contain.text', 'Reconnect: rejoin room, refetch board, replay queue').and('contain.text', 'High');
    editor().should('not.contain.text', '/card');
    cy.contains('[role=status]', 'All changes saved');
    cy.reload();
    cy.get('[data-testid=card-embed][data-card-id="TND-142"] button').should('have.attr', 'aria-label', 'Open card TND-142: Reconnect: rejoin room, refetch board, replay queue').click();
    cy.location('pathname').should('eq', '/b/sprint-4/c/TND-142');
    cy.get('[data-testid=card-pane]').should('be.visible');
  });

  it('shows an embedded card as unavailable once it is deleted or moved to another board', () => {
    seedNotes().then((id) => {
      openNote(id);
      // Enter picks the first match once the board's cards have loaded and the match is listed.
      const pick = (id) => {
        cy.get('[role=dialog] input').type(id);
        cy.contains('[role=dialog] li', id).should('be.visible');
        cy.get('[role=dialog] input').type('{enter}');
      };
      editor().click().type('Cards:{enter}/card{enter}');
      pick('TND-147');
      cy.get('[data-testid=card-embed][data-card-id="TND-147"]').should('contain.text', 'Rate-limit');
      // A second embed: one card will leave the board, the other will be deleted.
      editor().type('{moveToEnd}{enter}/card{enter}');
      pick('TND-152');
      cy.get('[data-testid=card-embed][data-card-id="TND-152"]').should('contain.text', 'Cypress: viewer');
      cy.contains('[role=status]', 'All changes saved');
      app((m) => {
        const db = m.read();
        db.cards.find((c) => c.id === 'TND-147').boardId = 'hiring';
        db.cards = db.cards.filter((c) => c.id !== 'TND-152');
        m.write(db);
      });
      openNote(id);
    });
    cy.get('[data-testid=card-embed][data-card-id="TND-147"]').should('contain.text', 'TND-147 is unavailable').find('button').should('not.exist');
    cy.get('[data-testid=card-embed][data-card-id="TND-152"]').should('contain.text', 'TND-152 is unavailable');
  });

  it('says it is reconnecting while offline, then "Back online" once, after catching up', () => {
    seedNotes().then((id) => openNote(id));
    editor().click().type('Before.');
    cy.contains('[role=status]', 'All changes saved');
    app((m) => m.set({ offline: true }));
    status().should('have.attr', 'data-note-status', 'offline').and('contain.text', 'Reconnecting').and('contain.text', 'Keep the tab open');
    editor().type(' Written offline.');
    cy.contains('Back online').should('not.exist');
    app((m) => m.set({ offline: false }));
    status().should('have.attr', 'data-note-status', 'saved');
    cy.contains('[role=status]', 'Back online. The changes you made while offline are saved.').should('be.visible');
    cy.get('body').then(($b) => expect($b.find(':contains("Back online.")').filter('[role=status]').length).to.equal(1));
    cy.reload();
    editor().should('contain.text', 'Before. Written offline.');
  });

  it('gives a Viewer the pages and the note to read, without the slash menu, adding or renaming', () => {
    seedNotes().then((id) => {
      app((m) => {
        const db = m.read();
        db.memberships.find((x) => x.userId === 'mp').role = 'viewer';
        db.boards.find((b) => b.id === 'sprint-4').viewerIds = ['mp'];
        m.write(db);
      });
      openNote(id, { user: 'mp' });
    });
    group(SPRINT).should('exist').find('button[aria-label^="Rename"]').should('not.exist');
    sidebar().find('button[aria-label^="Add a page"]').should('not.exist');
    cy.get('section[aria-label="Hiring"]').should('not.exist'); // not shared with the Viewer
    editor().should('have.attr', 'contenteditable', 'false');
    cy.contains('Type / for headings').should('not.exist');
    cy.contains('button', 'Delete').should('not.exist');
  });

  it('works on a phone and a tablet: pages behind a toggle, no horizontal page scrolling', () => {
    seedNotes().then((id) => {
      [[375, 812], [768, 1024]].forEach(([w, h]) => {
        cy.viewport(w, h);
        openNote(id);
        sidebar().should('not.be.visible');
        cy.contains('button', 'Pages').should('have.attr', 'aria-expanded', 'false').click();
        sidebar().should('be.visible').contains('a', 'Socket event contract').should('be.visible');
        cy.document().then((doc) => expect(doc.documentElement.scrollWidth).to.be.at.most(doc.documentElement.clientWidth));
        editor().click().type('/');
        cy.get('[data-testid=slash-menu]').should('be.visible').then(($m) => {
          const r = $m[0].getBoundingClientRect();
          expect(r.right).to.be.at.most(w);
        });
        editor().type('{esc}{backspace}');
      });
    });
  });
});
