// Monitoring (client/src/features/monitoring/MonitoringPage.jsx), against the MOCK backend, whose
// GET /workspace/monitoring follows the server's shape and rules (server/src/services/
// monitoringService.js). Seed (src/mocks/seed.js): tv owner, mc admin, pa, at and mp members;
// today's reminders 3 sent, 1 in progress, 1 failed, 1 skipped; 3 more over earlier days. The mock
// seeds no attachments (the attachment specs expect none), so FILES below are added here: 3 ready
// files (1,618,931 bytes), 1 upload in progress, 1 deletion retrying after 2 attempts.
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
    m.as = (userId, method, path, body) => m.server.handle({ method, path, userId, simulated: true, body });
    return fn(m);
  });
}
const figure = (id) => cy.get(`[data-testid=${id}]`);
const noOverflow = () => cy.document().then((doc) => {
  expect(doc.documentElement.scrollWidth, 'no horizontal page scroll').to.be.at.most(doc.documentElement.clientWidth);
});
const FILES = [
  { id: 'att-cy-1', cardId: 'TND-119', boardId: 'sprint-4', fileName: 'positions-benchmark.pdf', mimeType: 'application/pdf', size: 1258291, kind: 'file', width: null, height: null, uploadedBy: 'mp', createdAt: '2026-11-26T10:12:00', status: 'ready' },
  { id: 'att-cy-2', cardId: 'TND-121', boardId: 'sprint-4', fileName: 'roles-matrix.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: 48640, kind: 'file', width: null, height: null, uploadedBy: 'tv', createdAt: '2026-11-27T15:40:00', status: 'ready' },
  { id: 'att-cy-3', cardId: 'TND-131', boardId: 'sprint-4', fileName: 'token-rotation-notes.pdf', mimeType: 'application/pdf', size: 312000, kind: 'file', width: null, height: null, uploadedBy: 'tv', createdAt: '2026-11-29T11:05:00', status: 'ready' },
  { id: 'att-cy-4', cardId: 'TND-142', boardId: 'sprint-4', fileName: 'reconnect-trace.txt', mimeType: 'text/plain', size: 20480, kind: 'file', width: null, height: null, uploadedBy: 'at', createdAt: '2026-12-01T00:05:00', status: 'pending', cleanupAt: '2026-12-01T23:59:00' },
  { id: 'att-cy-5', cardId: 'TND-138', boardId: 'sprint-4', fileName: 'old-wireframe.png', mimeType: 'image/png', size: 845000, kind: 'image', width: 1440, height: 900, uploadedBy: 'pa', createdAt: '2026-11-28T09:00:00', status: 'deleting', cleanupAt: '2026-12-01T23:58:00', deleteAttempts: 2, lastError: 'Deleting a file: Cloudinary answered 503.' },
];
const seedFiles = () => app((m) => { const db = m.read(); db.attachments = [...(db.attachments ?? []), ...FILES]; m.write(db); });
// Signed in on another page first, so the files are in the mock before Monitoring loads.
function openMonitoring(user = 'tv') {
  visit('/home', { user });
  seedFiles();
  visit('/monitoring', { user });
}
const demote = (userId) => app((m) => {
  const db = m.read();
  db.memberships.find((x) => x.userId === userId).role = 'viewer';
  m.write(db);
});

describe('Monitoring (owners and admins)', () => {
  beforeEach(() => cy.viewport(1440, 900));

  it('the owner opens it from the rail and sees this workspace\'s real figures', () => {
    visit('/home');
    seedFiles();
    app((m) => {
      // The upload in progress expires an hour after the mock's clock (a fixed date at the real time of day)
      // instead of at 23:59, so it still counts as uploading whatever the time of day, also just before midnight.
      const db = m.read();
      db.attachments.find((a) => a.id === 'att-cy-4').cleanupAt = new Date(Date.parse(m.db.now()) + 60 * 60_000).toISOString();
      m.write(db);
    });
    cy.get('nav[aria-label=Main] a[href="/monitoring"]').should('have.attr', 'aria-label', 'Monitoring').click();
    cy.location('pathname').should('eq', '/monitoring');
    cy.get('nav[aria-label=Main] a[href="/monitoring"]').should('have.attr', 'aria-current', 'page');
    cy.contains('h1', 'Monitoring').should('be.visible');
    cy.contains('Not built yet').should('not.exist');
    figure('mon-updated').should('contain.text', 'Updated');

    figure('mon-service').should('contain.text', 'API ready').and('contain.text', 'Live updates available');
    figure('mon-connected').should('contain.text', 'Connected now').and('contain.text', '1').and('contain.text', '1 open tab');
    figure('mon-members').should('contain.text', '5').and('contain.text', '1 owner · 1 admin · 3 members');

    figure('mon-storage').should('contain.text', '1.5 MB').and('contain.text', '3 files');
    figure('mon-uploading').should('contain.text', '1');
    figure('mon-expired').should('contain.text', '0');
    figure('mon-deletions').should('contain.text', '1');
    figure('mon-retrying').should('contain.text', '1');
    figure('mon-overdue').should('contain.text', '0');
    cy.get('[data-testid=mon-problem]').should('have.length', 1).first()
      .should('contain.text', 'old-wireframe.png').and('contain.text', '2 failed attempts').and('contain.text', 'Deleting a file: Cloudinary answered 503.');

    figure('mon-reminders-today').should('contain.text', 'Today (2026-12-01)').invoke('text').then((text) => {
      expect(text).to.contain('Total6').and.contain('Sent3').and.contain('In progress1').and.contain('Failed1').and.contain('Skipped1').and.contain('Expired0');
    });
    figure('mon-reminders-retained').invoke('text').then((text) => {
      expect(text).to.contain('Last 35 days').and.contain('Total9').and.contain('Sent5').and.contain('Expired1');
    });

    figure('mon-issues').should('contain.text', "1 of today's reminders failed after every attempt.")
      .and('contain.text', '1 file deletion has failed and will be retried.');
    figure('mon-errors').should('contain.text', 'Recent errors').and('contain.text', 'Unavailable.');
  });

  it('an admin can open it too', () => {
    openMonitoring('mc');
    cy.contains('h1', 'Monitoring').should('be.visible');
    figure('mon-members').should('contain.text', '5');
  });

  it('Refresh shows what changed, here a deletion now overdue', () => {
    openMonitoring();
    figure('mon-overdue').should('contain.text', '0');
    app((m) => {
      const db = m.read();
      // Due 10 minutes before the mock's clock (a fixed date at the real time of day), so it is past the
      // 5-minute overdue threshold whatever the time of day, also just after midnight.
      const cleanupAt = new Date(Date.parse(m.db.now()) - 10 * 60_000).toISOString();
      db.attachments.push({ id: 'att-cy-9', cardId: 'TND-133', boardId: 'sprint-4', fileName: 'stale.csv', mimeType: 'text/csv', size: 10, kind: 'file', uploadedBy: 'mc', createdAt: '2026-11-30T09:00:00', status: 'deleting', cleanupAt, deleteAttempts: 0, lastError: null });
      m.write(db);
    });
    cy.contains('button', 'Refresh').click();
    figure('mon-overdue').should('contain.text', '1');
    cy.get('[data-testid=mon-problem]').should('have.length', 2);
    // No failed attempts, so the mock lists it as a problem only because it is overdue.
    cy.contains('[data-testid=mon-problem]', 'stale.csv').should('be.visible');
    figure('mon-issues').should('contain.text', '1 file deletion is overdue. The cleanup job may not be running; tell Manish.');
  });

  it('shows a loading state, then an error with Try again, and keeps the last figures when a refresh fails', () => {
    visit('/home');
    seedFiles();
    app((m) => m.control.useMockControl.setState({ latency: 1500 }));
    cy.get('nav[aria-label=Main] a[href="/monitoring"]').click();
    cy.get('[aria-label="Loading monitoring"]').should('be.visible');
    figure('mon-storage').should('contain.text', '1.5 MB');

    app((m) => m.control.useMockControl.setState({ latency: 300, offline: true }));
    cy.contains('button', 'Refresh').click();
    cy.contains('[role=alert]', "Couldn't refresh").should('be.visible');
    figure('mon-storage').should('contain.text', '1.5 MB'); // the last figures stay, marked as such

    cy.get('nav[aria-label=Main] a[aria-label=Home]').filter(':visible').click();
    cy.get('nav[aria-label=Main] a[href="/monitoring"]').click();
    cy.contains("Couldn't load monitoring").should('be.visible');
    app((m) => m.control.useMockControl.setState({ offline: false }));
    cy.contains('button', 'Try again').click();
    figure('mon-storage').should('contain.text', '1.5 MB');
  });

  it('an empty workspace shows zeros and nothing to attend to, not missing figures', () => {
    visit('/home');
    app((m) => { const db = m.read(); db.attachments = []; db.reminders = []; m.write(db); });
    visit('/monitoring');
    figure('mon-storage').should('contain.text', '0 bytes').and('contain.text', '0 files');
    figure('mon-issues').should('contain.text', 'Nothing needs attention.');
    figure('mon-reminders-today').invoke('text').should('contain', 'Total0');
    figure('mon-errors').should('contain.text', 'Unavailable.');
  });
});

describe('Monitoring is not for members or Viewers', () => {
  beforeEach(() => cy.viewport(1440, 900));

  it('a member has no Monitoring link, gets the admins-only page, and the mock refuses the data', () => {
    visit('/home', { user: 'mp' });
    cy.get('nav[aria-label=Main] a[href="/settings"]').should('exist');
    cy.get('nav[aria-label=Main] a[href="/monitoring"]').should('not.exist');
    visit('/monitoring', { user: 'mp' });
    cy.contains('This page is for admins').should('be.visible');
    cy.get('[data-testid=mon-storage]').should('not.exist');
    app((m) => {
      expect(() => m.as('mp', 'GET', '/workspace/monitoring')).to.throw("You don't have permission to do that.");
      expect(() => m.as('tv', 'GET', '/workspace/monitoring?workspaceId=elsewhere')).to.throw('This page takes no parameters.');
    });
  });

  it('a Viewer is refused the same way', () => {
    visit('/home', { user: 'mp' });
    demote('mp');
    visit('/monitoring', { user: 'mp' });
    cy.contains('This page is for admins').should('be.visible');
    app((m) => expect(() => m.as('mp', 'GET', '/workspace/monitoring')).to.throw("You don't have permission to do that."));
  });
});

describe('Monitoring layouts', () => {
  [[375, 812], [768, 1024], [1440, 900]].forEach(([w, h]) => {
    it(`fits ${w}px without horizontal page scrolling`, () => {
      cy.viewport(w, h);
      openMonitoring();
      figure('mon-storage').should('contain.text', '1.5 MB');
      noOverflow();
      cy.get('[data-testid=mon-problem]').scrollIntoView().should('be.visible');
      figure('mon-reminders-retained').scrollIntoView().should('be.visible');
      noOverflow();
    });
  });

  it('on a phone, Monitoring is in the More menu for the owner', () => {
    cy.viewport(375, 812);
    visit('/home');
    cy.contains('nav[aria-label=Main] button', 'More').click();
    cy.contains('[role=dialog] a', 'Monitoring').click();
    cy.location('pathname').should('eq', '/monitoring');
  });
});
