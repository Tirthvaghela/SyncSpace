// The live notes UI (client/src/features/notes) against the MOCK backend: creating, editing,
// renaming, read-only Viewers and deleting. The mock keeps a note's document in this browser
// (client/src/mocks/notes.js); real syncing and storage are tested against the server in
// server/tests/realtime/notes.test.js, not here.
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
    const db = await load('/src/mocks/db.js');
    return fn({ read: () => db.readDb(), write: (d) => db.writeDb(d) });
  });
}
const createNote = (title) => {
  cy.contains('button', 'New note').click();
  cy.get('[role=dialog] input').first().type(title);
  cy.contains('[role=dialog] button', 'Create note').click();
  cy.location('pathname').should('match', /^\/notes\/[\w-]+$/);
};
const editor = () => cy.get('[role=textbox][aria-label=Note]');

describe('Notes (mock backend)', () => {
  it('is in the navigation, starts empty, and an editor creates a note and writes in it', () => {
    visit('/notes');
    cy.get('nav[aria-label=Main] a[href="/notes"]').should('have.attr', 'aria-label', 'Notes');
    cy.contains('No notes yet').should('be.visible');
    createNote('Sprint 14 retro');
    cy.get('input[aria-label=Title]').should('have.value', 'Sprint 14 retro');
    cy.get('[data-note-status]').should('have.attr', 'data-note-status', 'saved');
    editor().click().type('Went well: reconnect replay.');
    cy.contains('[role=status]', 'All changes saved').should('be.visible');
    cy.contains('a', 'All notes').click();
    cy.contains('ul[aria-label=Notes] li', 'Sprint 14 retro').should('contain.text', 'Went well: reconnect replay.');
  });

  it('keeps the text after a reload, and renames from the title', () => {
    visit('/notes');
    createNote('Keep me');
    editor().click().type('Persisted words');
    cy.contains('[role=status]', 'All changes saved');
    cy.reload();
    editor().should('contain.text', 'Persisted words');
    cy.get('input[aria-label=Title]').clear().type('Renamed note{enter}');
    cy.contains('a', 'All notes').click();
    cy.contains('ul[aria-label=Notes] li', 'Renamed note');
  });

  it('a Viewer of a shared board reads notes but cannot change or create them', () => {
    visit('/notes');
    createNote('Read only for viewers');
    editor().click().type('Visible to viewers');
    cy.contains('[role=status]', 'All changes saved');
    app((m) => {
      const db = m.read();
      db.memberships.find((x) => x.userId === 'mp').role = 'viewer';
      db.boards.find((b) => b.id === 'sprint-4').viewerIds = ['mp'];
      m.write(db);
    });
    visit('/notes', { user: 'mp' });
    cy.contains('button', 'New note').should('not.exist');
    cy.contains('a', 'Read only for viewers').click();
    cy.contains('You can read this note').should('be.visible');
    cy.get('input[aria-label=Title]').should('not.exist');
    editor().should('have.attr', 'contenteditable', 'false').and('contain.text', 'Visible to viewers');
    cy.contains('button', 'Delete').should('not.exist');
  });

  it('the creator deletes a note after confirming', () => {
    visit('/notes');
    createNote('Short lived');
    cy.contains('button', 'Delete').click();
    cy.contains('[role=dialog] button', 'Delete note').click();
    cy.location('pathname').should('eq', '/notes');
    cy.contains('Deleted "Short lived"'); // the toast
    cy.contains('No notes yet').should('be.visible');
    cy.get('ul[aria-label=Notes]').should('not.exist');
  });
});

// Other people's cursors in a note. TipTap draws a cursor only in a #rrggbb colour and makes
// anything else transparent; members' colours are CSS variables (var(--user-1)…), so without the
// conversion in NoteEditorPage.jsx (caretColor) a collaborator's caret line vanished and their
// name was dark text on no background: unreadable on the dark theme.
describe('Notes: a collaborator\'s cursor (mock backend)', () => {
  // WCAG relative luminance and contrast of two "rgb(r, g, b)" colours.
  const channels = (rgb) => rgb.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number);
  const luminance = (rgb) => {
    const [r, g, b] = channels(rgb).map((c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

  it('shows in the member\'s colour with a readable name, on the dark theme too', () => {
    visit('/notes');
    createNote('Cursor colours');
    editor().click().type('Written in the first window.');
    // A second copy of the app on the same note (the same browser storage, its own Yjs client):
    // this page draws its cursor as it would a teammate's.
    cy.location('pathname').then((path) => {
      cy.document().then((doc) => {
        const frame = doc.createElement('iframe');
        frame.id = 'second-window';
        frame.src = path;
        frame.style.cssText = 'position:fixed;right:0;bottom:0;width:900px;height:640px;z-index:9999;border:0';
        doc.body.appendChild(frame);
      });
    });
    cy.get('#second-window', { timeout: 20000 }).its('0.contentDocument.body').find('[role=textbox][aria-label=Note][contenteditable=true]', { timeout: 20000 })
      .click().type('{end} And in the second.');
    cy.document().then((doc) => { doc.documentElement.dataset.theme = 'dark'; });
    cy.get('.collaboration-carets__label', { timeout: 15000 }).first().should(($label) => {
      const label = getComputedStyle($label[0]);
      const caret = getComputedStyle($label[0].parentElement);
      expect($label.text()).to.eq('Tirth Vaghela');
      // Tirth's member colour, --user-1 (#FF7A45), not transparent.
      expect(label.backgroundColor).to.eq('rgb(255, 122, 69)');
      expect(caret.borderLeftColor).to.eq('rgb(255, 122, 69)');
      // The name is readable on its own background (WCAG AA for small text: 4.5).
      expect(contrast(label.color, label.backgroundColor)).to.be.at.least(4.5);
    });
  });
});
