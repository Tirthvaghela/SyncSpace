// Card attachments (client/src/features/cards/Attachments.jsx) against the MOCK backend, which
// follows the server's contract and rules (client/src/mocks/handlers/attachments.js; server:
// server/src/services/attachmentService.js). Mock storage stands in for Cloudinary, so these test
// the interface: uploading with progress, previews, opening and downloading, refusals, failure and
// retry, removing, Viewers, and other people's changes arriving live. The real upload path is
// tested against the server in server/tests/api/attachments.test.js and tests/e2e-real.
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

const CARD = '/b/sprint-4/c/TND-152';
// A real 1x1 PNG.
const PNG = Cypress.Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000005000172a3e2c00000000049454e44ae426082', 'hex');

function visit(path, { user = 'tv', before } = {}) {
  cy.visit(path, {
    onBeforeLoad(win) {
      win.performance.setResourceTimingBufferSize(2000);
      win.localStorage.setItem('syncspace.mock.auto', 'off');
      win.localStorage.setItem('syncspace.mock.refresh', user);
      before?.(win);
    },
  });
}
function app(fn) {
  return cy.window().then({ timeout: 20000 }, async (win) => {
    const loaded = win.performance.getEntriesByType('resource').map((entry) => entry.name).reverse();
    const load = (path) => new win.Function('url', 'return import(url)')(loaded.find((name) => new URL(name).pathname === path) ?? path);
    const m = { db: await load('/src/mocks/db.js'), server: await load('/src/mocks/server.js') };
    m.read = () => m.db.readDb();
    m.write = (d) => m.db.writeDb(d);
    m.as = (userId, method, path, body = {}) => m.server.handle({ method, path, userId, simulated: true, body: method === 'GET' ? undefined : { clientMutationId: `m_cy_${Math.random().toString(36).slice(2)}`, ...body } });
    return fn(m);
  });
}
const files = () => cy.get('section[aria-label=Files]');
const pick = (...chosen) => cy.get('[data-testid=file-input]').selectFile(chosen, { force: true });
const png = (fileName = 'diagram.png') => ({ contents: PNG, fileName, mimeType: 'image/png' });

describe('Card attachments (mock backend)', () => {
  it('starts empty, uploads with progress, then lists the file with its type, size and a preview', () => {
    visit(CARD);
    files().contains('No files attached. Images, PDFs, text and Office files up to 10 MB.').should('be.visible');
    pick(png());
    cy.get('[data-testid=upload] [role=progressbar]').should('exist');
    files().find('[data-testid=attachment]').should('have.length', 1).and('contain.text', 'diagram.png').and('contain.text', 'PNG · 69 B');
    cy.get('[data-testid=upload]').should('not.exist');
    files().find('[data-testid=attachment] img').should('have.attr', 'src').and('match', /^data:image\/png;base64,/);
    files().find('h3').should('contain.text', '1');
    // Stored, and still there after a reload.
    cy.reload();
    files().find('[data-testid=attachment]').should('contain.text', 'diagram.png');
    cy.contains('[aria-label=Activity]', 'attached diagram.png');
  });

  it('attaches a file with an uppercase extension (SCAN.PDF) and lists it under its own name', () => {
    visit(CARD);
    pick({ contents: Cypress.Buffer.from('%PDF-1.4\n%%EOF\n'), fileName: 'SCAN.PDF', mimeType: 'application/pdf' });
    files().find('[data-testid=attachment]').should('have.length', 1).and('contain.text', 'SCAN.PDF').and('contain.text', 'PDF');
    cy.get('[data-testid=upload]').should('not.exist');
    files().should('not.contain.text', "couldn't be verified");
  });

  it('opens a file in a new tab and downloads it under its own name', () => {
    visit(CARD);
    pick({ contents: Cypress.Buffer.from('Release notes'), fileName: 'notes.txt', mimeType: 'text/plain' });
    files().find('[data-testid=attachment]').should('contain.text', 'TXT');
    const tab = { location: {}, opener: 'me', close: () => {} };
    cy.window().then((win) => {
      cy.stub(win, 'open').as('open').returns(tab);
      cy.stub(win.HTMLAnchorElement.prototype, 'click').as('save').callsFake(function save() { win.saved = { href: this.href, download: this.download }; });
    });
    cy.get('button[aria-label="Open notes.txt"]').click();
    cy.get('@open').should('have.been.calledWith', '', '_blank');
    cy.wrap(tab).its('location.href').should('match', /^blob:/);
    cy.wrap(tab).should((t) => expect(t.opener).to.equal(null));
    cy.get('button[aria-label="Download notes.txt"]').click();
    cy.get('@save').should('have.been.calledOnce');
    cy.window().its('saved').should('deep.include', { download: 'notes.txt' });
  });

  it('refuses files of other types or over 10 MB before uploading anything', () => {
    visit(CARD);
    files().contains('No files attached');
    pick(
      { contents: Cypress.Buffer.from('<svg/>'), fileName: 'logo.svg', mimeType: 'image/svg+xml' },
      { contents: Cypress.Buffer.alloc(10 * 1024 * 1024 + 1), fileName: 'huge.pdf', mimeType: 'application/pdf' },
    );
    files().find('[role=alert]').should('have.length', 2);
    files().contains('logo.svg: Only images (PNG, JPEG, GIF, WebP), PDF, text, CSV and Word, Excel or PowerPoint files can be attached.');
    files().contains('huge.pdf: Files can be up to 10 MB.');
    cy.get('[data-testid=upload]').should('not.exist');
    app((m) => expect(m.read().attachments ?? []).to.have.length(0));
  });

  it('a failed upload shows the error and resumes with Try again; Dismiss drops it', () => {
    visit(CARD, { before: (win) => win.localStorage.setItem('syncspace.mock.failUpload', '1') });
    pick(png('first.png'));
    cy.get('[data-testid=upload] [role=alert]').should('contain.text', "Couldn't upload the file. Check your connection and try again.");
    cy.get('button[aria-label="Try uploading first.png again"]').click();
    files().find('[data-testid=attachment]').should('contain.text', 'first.png');
    // Another failure, dismissed this time.
    cy.window().then((win) => win.localStorage.setItem('syncspace.mock.failUpload', '1'));
    pick(png('second.png'));
    cy.get('button[aria-label="Dismiss second.png"]').click();
    cy.get('[data-testid=upload]').should('not.exist');
    files().find('[data-testid=attachment]').should('have.length', 1);
  });

  it('removes a file only after confirming', () => {
    visit(CARD);
    pick(png());
    files().find('[data-testid=attachment]').should('have.length', 1);
    cy.get('button[aria-label="Remove diagram.png"]').click();
    cy.contains('[role=dialog]', 'Remove this file?').contains('button', 'Cancel').click();
    files().find('[data-testid=attachment]').should('have.length', 1);
    cy.get('button[aria-label="Remove diagram.png"]').click();
    cy.contains('[role=dialog] button', 'Remove file').click();
    cy.get('[role=dialog]').should('not.exist');
    files().contains('No files attached');
    app((m) => expect(m.read().attachments).to.have.length(0));
  });

  it('a Viewer of a shared board opens files but cannot attach or remove them', () => {
    visit(CARD);
    pick(png());
    files().find('[data-testid=attachment]').should('have.length', 1);
    app((m) => {
      const db = m.read();
      db.memberships.find((x) => x.userId === 'mp').role = 'viewer';
      db.boards.find((b) => b.id === 'sprint-4').viewerIds = ['mp'];
      m.write(db);
    });
    visit(CARD, { user: 'mp' });
    files().find('[data-testid=attachment]').should('contain.text', 'diagram.png');
    cy.get('button[aria-label="Open diagram.png"]').should('be.visible');
    cy.get('button[aria-label="Remove diagram.png"]').should('not.exist');
    cy.contains('button', 'Attach file').should('not.exist');
    cy.get('[data-testid=file-input]').should('not.exist');
    // The mock server refuses a Viewer as the real one does.
    app((m) => {
      expect(() => m.as('mp', 'POST', '/cards/TND-152/attachments/uploads', { fileName: 'a.png', mimeType: 'image/png', size: 5 })).to.throw("You don't have permission to do that.");
    });
  });

  it("other people's uploads and removals appear without a reload", () => {
    visit(CARD);
    files().contains('No files attached');
    app((m) => {
      const { attachmentId } = m.as('mp', 'POST', '/cards/TND-152/attachments/uploads', { fileName: 'from-mimansa.pdf', mimeType: 'application/pdf', size: 1200 });
      const db = m.read();
      db.uploads = { ...db.uploads, [attachmentId]: { size: 1200, kept: false } };
      m.write(db);
      m.as('mp', 'POST', `/attachments/${attachmentId}/confirm`);
      return attachmentId;
    }).as('id');
    files().find('[data-testid=attachment]').should('contain.text', 'from-mimansa.pdf').and('contain.text', 'PDF · 1 KB');
    cy.get('@id').then((id) => app((m) => { m.as('mp', 'DELETE', `/attachments/${id}`); }));
    files().contains('No files attached');
  });
});
