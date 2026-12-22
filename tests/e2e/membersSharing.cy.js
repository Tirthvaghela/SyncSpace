// Members (roles, removal, leaving) and board sharing with Viewers, against the MOCK backend
// (client/src/mocks), which follows the server's rules (server/src/services/memberService.js and
// sharingService.js). Other people's actions are made through the mock server as that person
// (m.as), so their live events reach this tab as they would from the real server.
const PASSWORD = 'syncspace-demo';
let problems;

beforeEach(() => {
  problems = [];
  cy.on('window:before:load', (win) => {
    ['error', 'warn'].forEach((level) => {
      const original = win.console[level];
      win.console[level] = (...args) => { problems.push(args.join(' ')); original.apply(win.console, args); };
    });
  });
});
afterEach(() => { expect(problems, 'console errors and warnings').to.deep.equal([]); });

function visit(path, { user } = {}) {
  cy.visit(path, {
    onBeforeLoad(win) {
      win.performance.setResourceTimingBufferSize(2000);
      win.localStorage.setItem('syncspace.mock.auto', 'off');
      if (user) win.localStorage.setItem('syncspace.mock.refresh', user);
    },
  });
}

// Runs `fn` with the app's own modules (the same copies the page loaded).
function app(fn) {
  return cy.window().then({ timeout: 20000 }, async (win) => {
    const loaded = win.performance.getEntriesByType('resource').map((entry) => entry.name).reverse();
    const load = (path) => new win.Function('url', 'return import(url)')(loaded.find((name) => new URL(name).pathname === path) ?? path);
    const m = {
      db: await load('/src/mocks/db.js'), server: await load('/src/mocks/server.js'),
      mock: await load('/src/mocks/broadcast.js'), control: await load('/src/mocks/control.js'),
    };
    m.read = () => m.db.readDb();
    m.set = (knobs) => m.control.useMockControl.setState(knobs);
    // Another person's request. Resolves with the answer, or { status, message } when refused.
    m.as = (userId, method, path, body = {}) => {
      try {
        return m.server.handle({ method, path, userId, simulated: true, body: { clientMutationId: `m_cy_${Math.random().toString(36).slice(2)}`, ...body } });
      } catch (error) {
        return { status: error.status, message: error.message };
      }
    };
    m.win = win;
    return fn(m);
  });
}
const row = (name) => cy.contains('[data-member-id]', name);
const roleOf = (db, userId) => db.memberships.find((m) => m.userId === userId)?.role ?? null;
const openAccountMenu = (name) => cy.get(`button[aria-label="Account: ${name}"]`).click();

describe('Members page (mock)', () => {
  it('lists every member with name, email and role; the owner and you have no actions', () => {
    visit('/members', { user: 'tv' });
    cy.get('ul[aria-label="Workspace members"] > li').should('have.length', 5);
    row('Priyanka Awachar').should('contain.text', 'priyanka@team3.dev');
    row('Tirth Vaghela').should('contain.text', '(you)').within(() => {
      cy.get('[data-testid=role]').should('have.text', 'Owner');
      cy.get('select').should('not.exist');
      cy.contains('button', 'Remove').should('not.exist');
    });
    row('Manish Sunil Chaudhari').find('select').should('have.value', 'admin');
  });

  it('the owner changes a role: the list shows the server\'s answer', () => {
    visit('/members', { user: 'tv' });
    row('Mimansa Narendra Patle').find('select').select('Viewer');
    row('Mimansa Narendra Patle').find('select').should('have.value', 'viewer');
    cy.contains('Mimansa is now a Viewer').should('be.visible');
    cy.window().should((win) => expect(roleOf(JSON.parse(win.localStorage.getItem('syncspace.mock.db.v1')), 'mp')).to.equal('viewer'));
  });

  it('an admin switches members and viewers only, and has no actions on the owner, other admins or themselves', () => {
    visit('/members', { user: 'mc' });
    row('Priyanka Awachar').find('select option').then((options) => expect([...options].map((o) => o.textContent)).to.deep.equal(['Member', 'Viewer']));
    row('Tirth Vaghela').find('select').should('not.exist');
    row('Manish Sunil Chaudhari').find('select').should('not.exist');
    app((m) => m.as('tv', 'PATCH', '/workspace/members/at', { role: 'admin' }));
    row('Aadarsh Tripathi').within(() => {
      cy.get('[data-testid=role]').should('have.text', 'Admin');
      cy.contains('button', 'Remove').should('not.exist');
    });
    row('Priyanka Awachar').find('select').select('Viewer').should('have.value', 'viewer');
  });

  it('members cannot open Members, and it is not in their navigation; the server refuses them too', () => {
    visit('/members', { user: 'pa' });
    cy.contains('h1', 'This page is for admins').should('be.visible');
    cy.get('nav[aria-label="Main"] a[href="/members"]').should('not.exist');
    app((m) => expect(m.as('pa', 'PATCH', '/workspace/members/at', { role: 'viewer' }).status).to.equal(403));
  });

  it('removing asks first; cancelling keeps them, confirming removes them', () => {
    visit('/members', { user: 'tv' });
    row('Aadarsh Tripathi').contains('button', 'Remove').click();
    cy.get('[role=dialog]').contains('h2', 'Remove member?');
    cy.get('[role=dialog]').contains('button', 'Cancel').click();
    row('Aadarsh Tripathi').should('exist');
    row('Aadarsh Tripathi').contains('button', 'Remove').click();
    cy.get('[role=dialog]').contains('button', 'Remove Aadarsh').click();
    cy.get('[data-member-id="at"]').should('not.exist');
    cy.window().should((win) => expect(roleOf(JSON.parse(win.localStorage.getItem('syncspace.mock.db.v1')), 'at')).to.equal(null));
  });

  it('the owner cannot be removed, by the screen or the server', () => {
    visit('/members', { user: 'mc' });
    row('Tirth Vaghela').contains('button', 'Remove').should('not.exist');
    app((m) => expect(m.as('mc', 'DELETE', '/workspace/members/tv')).to.deep.equal({ status: 403, message: "The workspace owner can't be changed or removed." }));
  });

  it('a request that fails changes nothing on screen and says why', () => {
    visit('/members', { user: 'tv' });
    row('Priyanka Awachar').find('select').should('have.value', 'member');
    app((m) => m.set({ offline: true }));
    row('Priyanka Awachar').find('select').select('Viewer');
    cy.get('[role=alert]').should('contain.text', "Couldn't change Priyanka's role.");
    row('Priyanka Awachar').find('select').should('have.value', 'member');
    app((m) => { m.set({ offline: false }); expect(roleOf(m.read(), 'pa')).to.equal('member'); });
  });

  it('other people\'s changes appear live, without reloading', () => {
    visit('/members', { user: 'tv' });
    row('Priyanka Awachar').should('exist');
    app((m) => m.as('mc', 'PATCH', '/workspace/members/pa', { role: 'viewer' }));
    row('Priyanka Awachar').find('select').should('have.value', 'viewer');
    app((m) => m.as('mc', 'DELETE', '/workspace/members/at'));
    cy.get('[data-member-id="at"]').should('not.exist');
  });
});

describe('Leaving and being removed (mock)', () => {
  it('everyone but the owner may leave, after confirming; then onboarding opens', () => {
    visit('/home', { user: 'tv' });
    openAccountMenu('Tirth Vaghela');
    cy.get('[role=dialog][aria-label=Account]').should('be.visible').and('not.contain.text', 'Leave workspace');
    visit('/home', { user: 'mp' });
    openAccountMenu('Mimansa Narendra Patle');
    cy.contains('button', 'Leave workspace').click();
    cy.get('[role=dialog]').contains('h2', 'Leave workspace?');
    cy.get('[role=dialog]').contains('button', /^Leave workspace$/).click();
    cy.location('pathname').should('eq', '/onboarding');
    cy.window().should((win) => expect(roleOf(JSON.parse(win.localStorage.getItem('syncspace.mock.db.v1')), 'mp')).to.equal(null));
  });

  it('removed while signed in: the app leaves the workspace at once', () => {
    visit('/home', { user: 'mp' });
    cy.contains('h1', /./).should('exist');
    app((m) => m.as('tv', 'DELETE', '/workspace/members/mp'));
    cy.location('pathname').should('eq', '/onboarding');
  });
});

describe('Board sharing (mock)', () => {
  // A new board (the seeded demo board is open to every Viewer) and Mimansa made a Viewer.
  function setup() {
    visit('/boards', { user: 'tv' });
    cy.contains('h1', 'Boards').should('exist');
    return app((m) => {
      const board = m.as('tv', 'POST', '/boards', { name: 'Launch plan', template: 'blank' });
      m.as('tv', 'PATCH', '/workspace/members/mp', { role: 'viewer' });
      return board.id;
    });
  }

  it('owners and admins have a Share button; members do not', () => {
    setup().then((id) => {
      visit(`/b/${id}`, { user: 'tv' });
      cy.contains('button', 'Share').should('be.visible');
      visit(`/b/${id}`, { user: 'mc' });
      cy.contains('button', 'Share').should('be.visible');
      visit(`/b/${id}`, { user: 'pa' });
      cy.contains('h1', 'Launch').should('be.visible');
      cy.contains('button', 'Share').should('not.exist');
    });
  });

  it('shares with a Viewer and takes it back, showing who has access', () => {
    setup().then((id) => {
      visit(`/b/${id}`, { user: 'tv' });
      cy.contains('button', 'Share').click();
      cy.get('[role=dialog]').within(() => {
        cy.contains('Not shared with any viewer yet.');
        cy.get('select[aria-label="Viewer to share with"]').select('Mimansa Narendra Patle');
        cy.contains('button', /^Share$/).click();
        cy.get('[data-viewer-id="mp"]').should('contain.text', 'Mimansa Narendra Patle');
        cy.get('select[aria-label="Viewer to share with"] option').should('have.length', 1); // nobody else to add
      });
      cy.window().should((win) => expect(JSON.parse(win.localStorage.getItem('syncspace.mock.db.v1')).boards.find((b) => b.id === id).viewerIds).to.deep.equal(['mp']));
      cy.get('[data-viewer-id="mp"]').contains('button', 'Remove access').click();
      cy.get('[data-viewer-id="mp"]').should('not.exist');
      cy.get('[role=dialog]').contains('Not shared with any viewer yet.');
    });
  });

  it('the server refuses what the screen does not offer', () => {
    setup().then((id) => app((m) => {
      expect(m.as('pa', 'PUT', `/boards/${id}/viewers/mp`).status).to.equal(403);
      expect(m.as('tv', 'PUT', `/boards/${id}/viewers/pa`).status).to.equal(400);
      expect(m.as('mp', 'GET', `/boards/${id}/viewers`).status).to.equal(403);
    }));
  });

  it('a Viewer sees the board appear and disappear live; unshared while open, they are taken back to Boards', () => {
    setup().then((id) => {
      visit('/boards', { user: 'mp' });
      cy.contains('a', 'Sprint 4').should('be.visible'); // open to every Viewer
      cy.contains('a', 'Launch plan').should('not.exist');
      app((m) => m.as('tv', 'PUT', `/boards/${id}/viewers/mp`));
      cy.contains('a', 'Launch plan').click();
      cy.location('pathname').should('eq', `/b/${id}`);
      cy.contains('h1', 'Launch').should('be.visible');
      app((m) => m.as('tv', 'DELETE', `/boards/${id}/viewers/mp`));
      cy.location('pathname').should('eq', '/boards');
      cy.contains('a', 'Sprint 4').should('be.visible');
      cy.contains('a', 'Launch plan').should('not.exist');
    });
  });

  it('a Viewer made a member while the dialog is open drops off the list and the choices', () => {
    setup().then((id) => {
      visit(`/b/${id}`, { user: 'tv' });
      app((m) => m.as('tv', 'PUT', `/boards/${id}/viewers/mp`));
      cy.contains('button', 'Share').click();
      cy.get('[data-viewer-id="mp"]').should('exist');
      app((m) => m.as('mc', 'PATCH', '/workspace/members/mp', { role: 'member' }));
      cy.get('[data-viewer-id="mp"]').should('not.exist');
      cy.get('select[aria-label="Viewer to share with"]').should('be.disabled');
    });
  });

  it('unshared while disconnected: after reconnecting, the board is no longer shown', () => {
    setup().then((id) => {
      app((m) => m.as('tv', 'PUT', `/boards/${id}/viewers/mp`));
      visit(`/b/${id}`, { user: 'mp' });
      cy.contains('h1', 'Launch').should('be.visible');
      cy.get('[data-testid=connection]').should('contain.text', 'Live');
      app((m) => {
        m.mock.setMockConnection('offline');
        m.as('tv', 'DELETE', `/boards/${id}/viewers/mp`);
        m.mock.setMockConnection('live');
      });
      cy.contains("You can't open this board").should('be.visible');
    });
  });
});
