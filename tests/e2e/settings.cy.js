// Settings (client/src/features/settings/), against the MOCK backend, whose handlers follow the
// server's rules (server/src/services/auth/, workspaceSettingsService.js). Seed: tv is the owner,
// mc an admin, pa, at and mp members. The demo password is in src/mocks/seed.js.
const PASSWORD = 'syncspace-demo';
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

function visit(path, { user = 'mp' } = {}) {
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
    m.as = (userId, method, path, body = {}) => m.server.handle({ method, path, userId, simulated: true, body });
    return fn(m, win);
  });
}
const dbNow = (fn) => cy.window({ timeout: 10000 }).should((win) => fn(JSON.parse(win.localStorage.getItem('syncspace.mock.db.v1'))));
const noOverflow = () => cy.document().then((doc) => {
  expect(doc.documentElement.scrollWidth, 'no horizontal page scroll').to.be.at.most(doc.documentElement.clientWidth);
});
const panel = (name) => cy.get(`[data-testid=settings-${name}]`);
const toastSays = (text) => cy.contains('[role=status]', text).should('be.visible');
const demote = (userId) => app((m) => {
  const db = m.read();
  db.memberships.find((x) => x.userId === userId).role = 'viewer';
  m.write(db);
});
// Other sign-ins of `userId`, as if made on other devices.
const seedSessions = (userId, n) => app((m) => {
  const db = m.read();
  db.sessions ??= [];
  for (let i = 0; i < n; i += 1) {
    db.sessions.push({ id: `${'ab'.repeat(31)}${i}${i}`, userId, signedInAt: `2026-11-2${i}T09:00:00.000Z`, lastActiveAt: `2026-11-30T1${i}:00:00.000Z`, revoked: false });
  }
  m.write(db);
});

describe('Settings: access and navigation', () => {
  beforeEach(() => cy.viewport(1440, 900));

  it('a member opens it from the rail and the account menu, with personal sections only', () => {
    visit('/home');
    cy.get('nav[aria-label=Main] a[href="/settings"]').should('have.attr', 'aria-label', 'Settings').click();
    cy.location('pathname').should('eq', '/settings');
    cy.contains('h1', 'Settings').should('be.visible');
    cy.get('nav[aria-label=Main] a[href="/settings"]').should('have.attr', 'aria-current', 'page');
    ['profile', 'password', 'sessions'].forEach((name) => panel(name).should('be.visible'));
    panel('workspace').should('not.exist');
    panel('ownership').should('not.exist');
    cy.contains('Not built yet').should('not.exist');
    cy.get('[role=group][aria-label="Notification preferences"]').should('be.visible');

    cy.visit('/home');
    cy.get('nav[aria-label=Main] button[aria-label^="Account:"]').click();
    cy.contains('[role=dialog] a', 'Settings').click();
    cy.location('pathname').should('eq', '/settings');
  });

  it('a Viewer gets personal settings, and the mock refuses their workspace changes as the server does', () => {
    visit('/home');
    demote('mp');
    visit('/settings');
    panel('profile').should('be.visible');
    panel('workspace').should('not.exist');
    cy.contains('View only').should('be.visible');
    app((m) => {
      expect(() => m.as('mp', 'PATCH', '/workspace', { name: 'Hijacked', currentName: 'Team 3 · Weintern' })).to.throw("You don't have permission to do that.");
      expect(() => m.as('mp', 'POST', '/workspace/owner', { userId: 'mc', clientMutationId: 'm_cy_viewer_1' })).to.throw('Only the workspace owner can transfer ownership.');
    });
    dbNow((db) => expect(db.workspaces[0].name).to.eq('Team 3 · Weintern'));
  });

  it('an admin manages the workspace but not its ownership', () => {
    visit('/settings', { user: 'mc' });
    panel('workspace').should('be.visible');
    panel('ownership').should('not.exist');
    app((m) => expect(() => m.as('mc', 'POST', '/workspace/owner', { userId: 'pa', clientMutationId: 'm_cy_admin_1' })).to.throw('Only the workspace owner can transfer ownership.'));
  });
});

describe('Settings: personal', () => {
  beforeEach(() => cy.viewport(1440, 900));

  it('changes the name, after checking it, and the rest of the app follows', () => {
    visit('/settings');
    panel('profile').within(() => {
      cy.contains('mimansa@team3.dev');
      cy.contains('button', 'Save name').should('be.disabled');
      cy.get('input').clear().blur();
      cy.contains('Enter your name').should('be.visible');
      cy.get('input').type('a'.repeat(41)).blur();
      cy.contains('Use up to 40 characters for the first word of your name').should('be.visible');
      cy.get('input').clear().type('Mimansa N. Patle');
      cy.contains('button', 'Save name').click();
    });
    toastSays('Name saved.');
    cy.get('nav[aria-label=Main] button[aria-label="Account: Mimansa N. Patle"]').should('exist');
    dbNow((db) => expect(db.users.find((u) => u.id === 'mp')).to.include({ name: 'Mimansa N. Patle', firstName: 'Mimansa', initials: 'MP' }));
  });

  it('shows the server\'s refusal of a name (the mock follows the server rules)', () => {
    visit('/settings');
    app((m) => {
      expect(() => m.as('mp', 'PATCH', '/auth/me', { name: 'b'.repeat(45) })).to.throw('Use up to 40 characters for the first word of your name.');
      expect(() => m.as('mp', 'PATCH', '/auth/me', { name: 'X Y', userId: 'tv' })).to.throw('Check the form and try again.');
    });
    dbNow((db) => expect(db.users.find((u) => u.id === 'tv').name).to.eq('Tirth Vaghela'));
  });

  it('changes the password with the current one; other sessions end, this one stays', () => {
    visit('/home');
    seedSessions('mp', 1);
    visit('/settings');
    panel('sessions').find('[data-testid=session]').should('have.length', 2);
    panel('password').within(() => {
      cy.get('input[autocomplete=current-password]').type('not-my-password-1');
      cy.get('input[autocomplete=new-password]').first().type('brand-new-pass-2');
      cy.get('input[autocomplete=new-password]').last().type('brand-new-pass-3').blur();
      cy.contains("Passwords don't match").should('be.visible');
      cy.get('input[autocomplete=new-password]').last().clear().type('brand-new-pass-2');
      cy.contains('button', 'Change password').click();
      cy.contains('[role=alert]', 'Your current password is wrong.').should('be.visible');
      cy.get('input[autocomplete=current-password]').clear().type(PASSWORD);
      cy.contains('button', 'Change password').click();
    });
    toastSays('Password changed. 1 other session was signed out.');
    panel('password').find('input[autocomplete=current-password]').should('have.value', '');
    panel('sessions').find('[data-testid=session]').should('have.length', 1).and('have.attr', 'data-current');
    dbNow((db) => expect(db.users.find((u) => u.id === 'mp').password).to.eq('brand-new-pass-2'));
    // This tab is still signed in.
    cy.reload();
    cy.contains('h1', 'Settings').should('be.visible');
  });

  it('five wrong current passwords lock it, as the login lock', () => {
    visit('/settings');
    app((m) => {
      for (let i = 1; i <= 4; i += 1) expect(() => m.as('mp', 'POST', '/auth/password', { currentPassword: `wrong-${i}-password`, newPassword: 'brand-new-pass-2' })).to.throw('Your current password is wrong.');
      expect(() => m.as('mp', 'POST', '/auth/password', { currentPassword: 'wrong-5-password', newPassword: 'brand-new-pass-2' })).to.throw('Too many attempts. Try again later.');
      expect(() => m.as('mp', 'POST', '/auth/password', { currentPassword: PASSWORD, newPassword: 'brand-new-pass-2' })).to.throw('Too many attempts. Try again later.');
    });
  });

  it('lists sessions, current first, and signs out one or all the others', () => {
    visit('/home');
    seedSessions('mp', 2);
    seedSessions('tv', 1); // someone else's: never listed
    visit('/settings');
    panel('sessions').within(() => {
      cy.get('[data-testid=session]').should('have.length', 3);
      cy.get('[data-testid=session]').first().should('contain.text', 'This session').and('contain.text', 'CURRENT').and('have.attr', 'data-current');
      cy.get('[data-testid=session]').eq(1).should('contain.text', 'Signed in Nov').and('contain.text', 'Last active');
      cy.get('[data-testid=session]').first().contains('button', 'Sign out').should('not.exist');
      cy.get('[data-testid=session]').eq(1).contains('button', 'Sign out').click();
    });
    toastSays('Session signed out.');
    panel('sessions').find('[data-testid=session]').should('have.length', 2);
    panel('sessions').contains('button', 'Sign out other sessions').click();
    cy.contains('[role=dialog]', 'Sign out other sessions?').within(() => {
      cy.contains('Your other session will be signed out at once');
      cy.contains('button', 'Sign out session').click();
    });
    toastSays('Signed out of 1 other session.');
    panel('sessions').within(() => {
      cy.get('[data-testid=session]').should('have.length', 1);
      cy.contains("You're only signed in here.");
    });
    dbNow((db) => expect(db.sessions.filter((s) => s.userId === 'tv' && !s.revoked)).to.have.length(1));
    // The current one can't be ended from here, even asked directly.
    app((m) => {
      const current = m.read().sessions.find((s) => s.userId === 'mp' && !s.revoked);
      expect(() => m.as('mp', 'DELETE', `/auth/sessions/${current.id}`)).to.throw("This is the session you're using. Log out to end it.");
    });
  });

  it('a session ended elsewhere can no longer refresh', () => {
    visit('/settings');
    panel('sessions').find('[data-testid=session]').should('have.length', 1);
    app((m, win) => {
      const db = m.read();
      db.sessions.find((s) => s.id === win.localStorage.getItem('syncspace.mock.session')).revoked = true;
      m.write(db);
    });
    cy.reload();
    cy.location('pathname', { timeout: 10000 }).should('eq', '/login');
  });

  it('shows an error when the server can\'t be reached, and keeps what was typed', () => {
    visit('/settings');
    panel('profile').find('input').clear().type('Mimansa Offline');
    app((m) => m.control.useMockControl.setState({ offline: true }));
    panel('profile').contains('button', 'Save name').click();
    panel('profile').find('[role=alert]').should('be.visible');
    panel('profile').find('input').should('have.value', 'Mimansa Offline');
    app((m) => m.control.useMockControl.setState({ offline: false }));
    dbNow((db) => expect(db.users.find((u) => u.id === 'mp').name).to.eq('Mimansa Narendra Patle'));
  });
});

describe('Settings: workspace and ownership', () => {
  beforeEach(() => cy.viewport(1440, 900));

  it('the owner renames the workspace; the badge follows the name everywhere', () => {
    visit('/settings', { user: 'tv' });
    panel('workspace').within(() => {
      cy.get('[data-testid=badge-preview]').should('have.text', 'T3');
      cy.get('input').clear().type('Weintern Platform');
      cy.get('[data-testid=badge-preview]').should('have.text', 'WP');
      cy.get('[data-testid=member-counts]').should('contain.text', '1 owner').and('contain.text', '1 admin').and('contain.text', '3 members');
      cy.contains('a', 'Manage members and roles').should('have.attr', 'href', '/members');
      cy.contains('button', 'Save name').click();
    });
    toastSays('Workspace renamed.');
    cy.get('nav[aria-label=Main] a[href="/home"]').first().should('have.attr', 'aria-label', 'Weintern Platform').and('contain.text', 'WP');
    dbNow((db) => expect(db.workspaces[0]).to.include({ name: 'Weintern Platform', badge: 'WP', slug: 'team-3' }));
  });

  it('a rename made by someone else meanwhile is reported, not overwritten', () => {
    visit('/settings', { user: 'tv' });
    panel('workspace').find('input').clear().type('My Name');
    app((m) => m.as('mc', 'PATCH', '/workspace', { name: 'Admin Name', currentName: 'Team 3 · Weintern' }));
    panel('workspace').contains('button', 'Save name').click();
    panel('workspace').find('[role=alert]').should('contain.text', 'Someone renamed the workspace to "Admin Name" meanwhile');
    panel('workspace').find('input').should('have.value', 'Admin Name');
    dbNow((db) => expect(db.workspaces[0].name).to.eq('Admin Name'));
  });

  it('the owner transfers ownership to an admin after confirming, and becomes an admin', () => {
    visit('/settings', { user: 'tv' });
    panel('ownership').within(() => {
      cy.contains('button', 'Transfer ownership').should('be.disabled');
      cy.get('select option').then((options) => expect([...options].map((o) => o.textContent)).to.deep.equal(['Choose an admin', 'Manish Sunil Chaudhari']));
      cy.get('select').select('Manish Sunil Chaudhari');
      cy.contains('button', 'Transfer ownership').click();
    });
    cy.contains('[role=dialog]', 'Transfer ownership?').within(() => {
      cy.contains('Manish becomes the owner of Team 3 · Weintern.');
      cy.contains('You become an admin.');
      cy.contains('button', 'Make Manish the owner').should('be.disabled');
      cy.contains('button', 'I understand that I will become an admin.').click();
      cy.contains('button', 'Make Manish the owner').click();
    });
    toastSays("Manish is now the owner. You're an admin.");
    panel('ownership').should('not.exist');
    panel('workspace').should('be.visible'); // still an admin
    panel('profile').should('contain.text', 'Admin');
    dbNow((db) => {
      const roles = Object.fromEntries(db.memberships.map((x) => [x.userId, x.role]));
      expect(roles).to.include({ tv: 'admin', mc: 'owner' });
      expect(db.notifications.some((n) => n.userId === 'mc' && n.text === 'made you the owner of Team 3 · Weintern')).to.eq(true);
    });
  });

  it('cancelling the confirmation changes nothing; without other admins it explains why it can\'t', () => {
    visit('/settings', { user: 'tv' });
    panel('ownership').find('select').select('Manish Sunil Chaudhari');
    panel('ownership').contains('button', 'Transfer ownership').click();
    cy.contains('[role=dialog] button', 'Cancel').click();
    cy.get('[role=dialog]').should('not.exist');
    dbNow((db) => expect(db.memberships.find((x) => x.userId === 'tv').role).to.eq('owner'));
    app((m) => {
      expect(() => m.as('tv', 'POST', '/workspace/owner', { userId: 'pa', clientMutationId: 'm_cy_tx_1' })).to.throw('Ownership can only go to an admin. Make them an admin first.');
      const db = m.read();
      db.memberships.find((x) => x.userId === 'mc').role = 'member';
      m.write(db);
    });
    cy.reload();
    panel('ownership').should('contain.text', 'Ownership can only go to an admin.').find('select').should('not.exist');
  });
});

describe('Settings: layouts', () => {
  [[375, 812], [768, 1024], [1440, 900]].forEach(([w, h]) => {
    it(`fits ${w}px without horizontal page scrolling`, () => {
      cy.viewport(w, h);
      visit('/settings', { user: 'tv' });
      ['profile', 'password', 'sessions', 'workspace', 'ownership'].forEach((name) => panel(name).should('exist'));
      panel('profile').should('be.visible');
      noOverflow();
      panel('ownership').scrollIntoView().should('be.visible');
      noOverflow();
    });
  });

  it('on a phone, Settings is in the More menu', () => {
    cy.viewport(375, 812);
    visit('/home');
    cy.contains('nav[aria-label=Main] button', 'More').click();
    cy.contains('[role=dialog] a', 'Settings').click();
    cy.location('pathname').should('eq', '/settings');
  });
});
