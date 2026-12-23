// My Tasks, Activity, the owner-only Admin invitation rule, the Inbox "Today" group and search in
// the command palette, against the MOCK backend (client/src/mocks), which answers as the server
// does (server/src/services/searchService.js, invitationService.js). The mock's today is
// 2026-12-01 (client/src/lib/dates.js).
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

// The app's own mock modules, to act as another person (m.as) or change the mock database.
function app(fn) {
  return cy.window().then({ timeout: 20000 }, async (win) => {
    const loaded = win.performance.getEntriesByType('resource').map((entry) => entry.name).reverse();
    const load = (path) => new win.Function('url', 'return import(url)')(loaded.find((name) => new URL(name).pathname === path) ?? path);
    const m = { db: await load('/src/mocks/db.js'), server: await load('/src/mocks/server.js'), win };
    m.read = () => m.db.readDb();
    m.write = (db) => m.db.writeDb(db);
    m.as = (userId, method, path, body = {}) => {
      try {
        return m.server.handle({ method, path, userId, simulated: true, body: { clientMutationId: `m_cy_${Math.random().toString(36).slice(2)}`, ...body } });
      } catch (error) {
        return { status: error.status, message: error.message };
      }
    };
    return fn(m);
  });
}
const section = (name) => cy.get(`ul[aria-label="${name}"]`);

describe('My Tasks', () => {
  it('lists my cards by when they are due, with done cards last, and opens a card', () => {
    visit('/tasks');
    cy.contains('h1', 'My Tasks').should('be.visible');
    section('Overdue').should('contain.text', 'TND-142').and('contain.text', 'Overdue 3d');
    section('This week').should('contain.text', 'TND-131').and('contain.text', 'TND-147');
    section('Done').should('contain.text', 'TND-121');
    cy.get('ul[aria-label]').then((lists) => expect([...lists].map((l) => l.getAttribute('aria-label'))).to.deep.equal(['Overdue', 'This week', 'Done']));
    section('This week').contains('a', 'TND-131').click();
    cy.location('pathname').should('eq', '/b/sprint-4/c/TND-131');
  });

  it('is in the navigation without the Preview badge', () => {
    visit('/home');
    // The rail marks pages not built yet with "(Preview)" in the link's name.
    cy.get('nav[aria-label=Main] a[href="/tasks"]').should('have.attr', 'aria-label', 'My Tasks');
    cy.get('nav[aria-label=Main] a[href="/activity"]').should('have.attr', 'aria-label', 'Activity');
    cy.get('nav[aria-label=Main] a[href="/settings"]').should('have.attr', 'aria-label', 'Settings'); // built in Phase 4
    cy.get('nav[aria-label=Main] a[href="/integrations"]').should('not.exist'); // dropped, never built
  });

  it('says so when nothing is assigned', () => {
    visit('/tasks', { user: 'tv' });
    app((m) => { const db = m.read(); db.cards.forEach((c) => { c.assigneeIds = c.assigneeIds.filter((id) => id !== 'tv'); }); m.write(db); });
    cy.reload();
    cy.contains('Nothing assigned to you').should('be.visible');
  });
});

describe('Activity', () => {
  it('shows the latest changes by day, with who did them and links to the board and card', () => {
    visit('/activity');
    cy.contains('h1', 'Activity').should('be.visible');
    cy.contains('li', 'changed due date Nov 26 → Nov 28').within(() => {
      cy.contains('Mimansa Narendra Patle');
      cy.contains('a', 'TND-142').should('have.attr', 'href', '/b/sprint-4/c/TND-142');
    });
    cy.contains('Showing the latest');
  });
});

describe('Admin invitations are the owner\'s', () => {
  it('the owner may invite as Admin; an admin only as Member or Viewer', () => {
    visit('/members', { user: 'tv' });
    cy.contains('button', 'Invite').click();
    cy.get('[role=dialog] select option').then((o) => expect([...o].map((x) => x.textContent)).to.deep.equal(['Member', 'Admin', 'Viewer']));
    visit('/members', { user: 'mc' });
    cy.contains('button', 'Invite').click();
    cy.get('[role=dialog] select option').then((o) => expect([...o].map((x) => x.textContent)).to.deep.equal(['Member', 'Viewer']));
  });

  it('the mock refuses an admin inviting an admin, as the server does', () => {
    visit('/members', { user: 'mc' });
    app((m) => {
      expect(m.as('mc', 'POST', '/workspace/invites', { invites: [{ email: 'boss@weintern.example', role: 'admin' }] }))
        .to.deep.equal({ status: 403, message: 'Only the owner can invite someone as an admin.' });
    });
  });

  it('an admin sees the owner\'s admin invitation but cannot send it again or revoke it', () => {
    visit('/members', { user: 'mc' });
    app((m) => { m.as('tv', 'POST', '/workspace/invites', { invites: [{ email: 'new.admin@weintern.example', role: 'admin' }] }); });
    cy.reload();
    cy.contains('[data-invitation-id]', 'new.admin@weintern.example').within(() => {
      cy.contains('Only the owner can manage admin invitations');
      cy.contains('button', 'Send again').should('not.exist');
    });
    cy.contains('[data-invitation-id]', 'qa.intern@weintern.example').contains('button', 'Send again').should('exist');
  });
});

describe('Inbox "Today"', () => {
  it('groups by the local day, also just after local midnight', () => {
    visit('/inbox', { user: 'mp' });
    app((m) => {
      const db = m.read();
      // 00:30 on Dec 1 here: in the UTC string it is still Nov 30 anywhere east of UTC.
      const createdAt = new m.win.Date(2026, 11, 1, 0, 30).toISOString();
      db.notifications.unshift({ id: 'n-midnight', userId: 'mp', type: 'mention', actorId: 'tv', cardId: 'TND-131', boardId: 'sprint-4', text: 'mentioned you in', createdAt, read: false, quote: 'Just after midnight' });
      m.write(db);
    });
    cy.reload();
    cy.get('section[aria-label="Today"]').should('contain.text', 'Just after midnight');
  });
});

describe('Search in the command palette', () => {
  const palette = (text) => {
    cy.get('button[aria-label="Search, jump to, or run a command"]').click();
    cy.get('[role=dialog] input[role=combobox]').type(text);
  };

  it('finds cards on every board I may open, and opens one', () => {
    visit('/home');
    palette('rotation');
    cy.contains('[role=option]', 'Refresh-token rotation with httpOnly cookie').should('contain.text', 'TND-131').click();
    cy.location('pathname').should('eq', '/b/sprint-4/c/TND-131');
  });

  it('finds comments, showing a snippet and the card', () => {
    visit('/home');
    palette('announcement');
    cy.contains('[role=presentation]', 'Comments').should('exist');
    cy.contains('[role=option]', 'the drop announcement should include the position').should('contain.text', 'TND-138');
  });

  it('a card id finds that card', () => {
    visit('/home');
    palette('tnd-127');
    cy.contains('[role=option]', 'Text index for cards, notes and comments').should('contain.text', 'TND-127');
  });

  it('never shows cards on an archived list', () => {
    visit('/home');
    app((m) => { const db = m.read(); db.lists.forEach((l) => { if (l.id === 'doing') l.archived = true; }); m.write(db); });
    cy.reload();
    palette('rotation');
    cy.contains('Nothing matches "rotation"').should('be.visible');
  });
});
