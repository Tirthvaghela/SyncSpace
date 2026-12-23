// Invitations against the MOCK backend (client/src/mocks), which answers as the server does
// (server/src/services/invitationService.js): per-address results when inviting, pending
// invitations with "Send again" and "Revoke" on Members, and a new person keeping their invitation
// through sign-up and email verification. The seed has one pending invitation, for
// qa.intern@weintern.example (no account yet), with the link /invite/demo-invite.
const PASSWORD = 'long-enough-1';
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

function visit(path, { user, signedOut } = {}) {
  cy.visit(path, {
    onBeforeLoad(win) {
      win.performance.setResourceTimingBufferSize(2000);
      win.localStorage.setItem('syncspace.mock.auto', 'off');
      if (user) win.localStorage.setItem('syncspace.mock.refresh', user);
      if (signedOut) win.localStorage.setItem('syncspace.mock.refresh', 'none');
    },
  });
}

// Runs `fn` with the app's own mock modules (the same copies the page loaded).
function app(fn) {
  return cy.window().then({ timeout: 20000 }, async (win) => {
    const loaded = win.performance.getEntriesByType('resource').map((entry) => entry.name).reverse();
    const load = (path) => new win.Function('url', 'return import(url)')(loaded.find((name) => new URL(name).pathname === path) ?? path);
    const m = { db: await load('/src/mocks/db.js'), server: await load('/src/mocks/server.js') };
    m.read = () => m.db.readDb();
    m.as = (userId, method, path, body = {}) => m.server.handle({ method, path, userId, simulated: true, body: { clientMutationId: `m_cy_${Math.random().toString(36).slice(2)}`, ...body } });
    return fn(m);
  });
}
const invites = (win) => JSON.parse(win.localStorage.getItem('syncspace.mock.db.v1')).invites;
const pendingRow = (email) => cy.contains('[data-invitation-id]', email);
const openInvite = () => cy.contains('button', /^Invite$/).click();
const inviteDialog = () => cy.get('[role=dialog]');

describe('Invite dialog: what the server answered for the address', () => {
  it('a new address: "Invited" and the invitation appears under Pending invitations', () => {
    visit('/members', { user: 'tv' });
    pendingRow('qa.intern@weintern.example').should('be.visible');
    openInvite();
    inviteDialog().find('input[type=email]').type('new.hire@weintern.example');
    inviteDialog().find('select').select('Viewer');
    inviteDialog().contains('button', 'Send invite').click();
    cy.contains('Invited new.hire@weintern.example').should('be.visible');
    inviteDialog().should('not.exist');
    pendingRow('new.hire@weintern.example').should('contain.text', 'Viewer');
  });

  it('an address already invited: says no new email was sent, and does not claim it invited them', () => {
    visit('/members', { user: 'tv' });
    openInvite();
    inviteDialog().find('input[type=email]').type('qa.intern@weintern.example');
    inviteDialog().contains('button', 'Send invite').click();
    inviteDialog().find('[role=status]').should('contain.text', 'already has a pending invitation, so no new email was sent');
    cy.contains('Invited qa.intern@weintern.example').should('not.exist');
    inviteDialog().contains('button', 'Close').click();
    cy.window().then((win) => expect(invites(win).filter((i) => i.email === 'qa.intern@weintern.example')).to.have.length(1));
  });

  it('an existing member: the server\'s refusal is shown', () => {
    visit('/members', { user: 'tv' });
    openInvite();
    inviteDialog().find('input[type=email]').type('priyanka@team3.dev');
    inviteDialog().contains('button', 'Send invite').click();
    inviteDialog().find('[role=alert]').should('contain.text', 'That person is already a member of this workspace.');
  });

  it('a double Enter sends one request', () => {
    visit('/members', { user: 'tv' });
    openInvite();
    inviteDialog().find('input[type=email]').type('twice@weintern.example');
    inviteDialog().contains('button', 'Send invite').should('be.enabled'); // Enter submits only once the form is valid
    inviteDialog().find('input[type=email]').type('{enter}{enter}');
    cy.contains('Invited twice@weintern.example');
    cy.window().then((win) => expect(invites(win).filter((i) => i.email === 'twice@weintern.example')).to.have.length(1));
  });
});

describe('Pending invitations on Members', () => {
  it('Send again: a new link replaces the old one, which stops working', () => {
    visit('/members', { user: 'tv' });
    pendingRow('qa.intern@weintern.example').contains('button', 'Send again').click();
    cy.contains('Sent a new link to qa.intern@weintern.example').should('be.visible');
    cy.window().then((win) => expect(invites(win)[0].token).not.to.equal('demo-invite'));
    visit('/invite/demo-invite', { signedOut: true });
    cy.contains('This invitation is no longer valid. Ask for a new one.');
  });

  it('Revoke asks first: cancelling keeps it; confirming revokes it and its link stops working', () => {
    visit('/members', { user: 'mc' }); // an admin
    pendingRow('qa.intern@weintern.example').contains('button', 'Revoke').click();
    cy.get('[role=dialog]').should('contain.text', 'qa.intern@weintern.example').contains('button', 'Cancel').click();
    pendingRow('qa.intern@weintern.example').should('be.visible');
    cy.window().then((win) => expect(invites(win)[0].status).to.equal('pending'));
    pendingRow('qa.intern@weintern.example').contains('button', 'Revoke').click();
    cy.get('[role=dialog]').contains('button', 'Revoke invitation').click();
    cy.contains('Revoked the invitation to qa.intern@weintern.example').should('be.visible');
    cy.get('[data-invitation-id]').should('not.exist');
    cy.contains('No pending invitations.');
    cy.window().then((win) => expect(invites(win)[0].status).to.equal('revoked'));
    visit('/invite/demo-invite', { signedOut: true });
    cy.contains('This invitation is no longer valid. Ask for a new one.');
  });

  it('revoked elsewhere meanwhile: the refusal is shown and the list is loaded again', () => {
    visit('/members', { user: 'tv' });
    pendingRow('qa.intern@weintern.example').should('be.visible');
    app((m) => m.as('mc', 'DELETE', '/workspace/invitations/inv-demo'));
    pendingRow('qa.intern@weintern.example').contains('button', 'Send again').click();
    cy.contains('[role=alert]', 'This invitation is no longer pending.');
    cy.get('[data-invitation-id]').should('not.exist');
  });

  it('the server refuses members (they cannot open Members either)', () => {
    visit('/home', { user: 'mp' });
    app((m) => {
      expect(() => m.as('mp', 'GET', '/workspace/invitations')).to.throw('Only owners and admins can manage invitations.');
      expect(() => m.as('mp', 'DELETE', '/workspace/invitations/inv-demo')).to.throw('Only owners and admins can manage invitations.');
    });
  });
});

describe('A new person keeps their invitation through sign-up and email verification', () => {
  const signUp = () => {
    visit('/invite/demo-invite', { signedOut: true });
    cy.contains("You're invited to");
    cy.contains('button', 'Create one with qa.intern@weintern.example').click();
    cy.location('pathname').should('eq', '/signup');
    cy.get('input[type=email]').should('have.value', 'qa.intern@weintern.example');
    cy.get('input').eq(0).type('Quinn Intern');
    cy.get('input[type=password]').type(PASSWORD);
    cy.contains('button', 'Create account').click();
    cy.contains('Check qa.intern@weintern.example for a verification link');
    // The verification link, opened as from the email (a fresh page load).
    visit('/verify?token=verify-qa.intern@weintern.example');
    choosePassword(PASSWORD);
    cy.contains('Email verified');
  };
  const acceptAndCheck = () => {
    cy.location('pathname').should('eq', '/invite/demo-invite');
    cy.contains('button', 'Accept and join').click();
    cy.location('pathname').should('eq', '/home');
    cy.window().then((win) => {
      const db = JSON.parse(win.localStorage.getItem('syncspace.mock.db.v1'));
      const quinn = db.users.find((u) => u.email === 'qa.intern@weintern.example');
      expect(db.memberships.filter((m) => m.userId === quinn.id)).to.deep.equal([{ userId: quinn.id, workspaceId: 'team-3', role: 'member' }]);
      expect(db.workspaces).to.have.length(1); // no workspace of their own was created
      expect(win.localStorage.getItem('syncspace.pendingInvite')).to.equal(null);
    });
  };

  it('verification leads back to the invitation, which they accept as a Member', () => {
    signUp();
    cy.contains('button', 'Continue to your invitation').click();
    acceptAndCheck();
  });

  it('arriving at onboarding instead, they are offered the invitation rather than creating a workspace', () => {
    signUp();
    visit('/home');
    cy.location('pathname').should('eq', '/onboarding');
    cy.get('[role=status]').should('contain.text', 'You have an invitation waiting').contains('a', 'Open the invitation').click();
    acceptAndCheck();
  });

  it('logging in instead of signing up also returns to the invitation', () => {
    visit('/invite/demo-invite', { signedOut: true });
    cy.contains('button', 'Accept and join').click();
    cy.location('pathname').should('eq', '/login');
    cy.contains('a', 'Create an account').click();
    cy.location('pathname').should('eq', '/signup');
    cy.contains('a', 'Log in').click();
    cy.get('input[type=email]').type('priyanka@team3.dev');
    cy.get('input[type=password]').type('syncspace-demo');
    cy.contains('button', /^Log in$/).click();
    cy.location('pathname').should('eq', '/invite/demo-invite');
    // Someone else's invitation: refused clearly, and nothing changes.
    cy.contains('button', 'Accept and join').click();
    cy.contains('[role=alert]', 'This invitation is for qa.intern@weintern.example. Log in with that account to accept it.');
  });

  it('an invitation revoked before they finish: the page says so, and onboarding no longer offers it', () => {
    signUp();
    app((m) => m.as('tv', 'DELETE', '/workspace/invitations/inv-demo'));
    cy.contains('button', 'Continue to your invitation').click();
    cy.contains('This invitation is no longer valid. Ask for a new one.');
    cy.window().should((win) => expect(win.localStorage.getItem('syncspace.pendingInvite')).to.equal(null));
    visit('/onboarding');
    cy.contains('Name your');
    cy.contains('You have an invitation waiting').should('not.exist');
  });

  it('a sign-up without an invitation is unchanged: verification leads to onboarding, with no invitation offered', () => {
    visit('/signup', { signedOut: true });
    cy.get('input').eq(0).type('Solo Person');
    cy.get('input').eq(1).type('solo@weintern.example');
    cy.get('input').eq(2).type(PASSWORD);
    cy.contains('button', 'Create account').click();
    cy.contains('Check solo@weintern.example for a verification link');
    visit('/verify?token=verify-solo@weintern.example');
    choosePassword(PASSWORD);
    cy.contains('button', /^Continue$/).click();
    cy.location('pathname').should('eq', '/onboarding');
    cy.contains('You have an invitation waiting').should('not.exist');
  });
});

describe('Onboarding invitations: each address gets its own result', () => {
  const newOwner = () => {
    visit('/signup', { signedOut: true });
    cy.get('input').eq(0).type('Night Owner');
    cy.get('input').eq(1).type('night@weintern.example');
    cy.get('input').eq(2).type(PASSWORD);
    cy.contains('button', 'Create account').click();
    cy.contains('Check night@weintern.example for a verification link');
    visit('/verify?token=verify-night@weintern.example');
    choosePassword(PASSWORD);
    cy.contains('button', /^Continue$/).click();
    cy.contains('label', 'Workspace name').parent().next('input').type('Night Shift');
    cy.contains('button', 'Create workspace').click();
    cy.get('input[aria-label="Email 1"]').should('be.visible');
  };

  it('all invited: each is shown as Invited, then on to the first board', () => {
    newOwner();
    cy.get('input[aria-label="Email 1"]').type('one@weintern.example');
    cy.get('input[aria-label="Email 2"]').type('two@weintern.example');
    cy.contains('button', 'Send 2 invites').click();
    cy.get('li[data-status=invited]').should('have.length', 2);
    cy.contains('An invitation email is on its way to each of them.');
    cy.contains('button', 'Continue').click();
    cy.contains('h1', 'Start your');
  });

  it('a mixed batch: the results say who was invited and who was not, then Continue', () => {
    newOwner();
    // Someone already invited to this workspace, from another tab.
    app((m) => {
      const me = m.read().users.find((u) => u.email === 'night@weintern.example');
      m.as(me.id, 'POST', '/workspace/invites', { invites: [{ email: 'dup@weintern.example', role: 'member' }] });
    });
    cy.get('input[aria-label="Email 1"]').type('fresh@weintern.example');
    cy.get('input[aria-label="Email 2"]').type('dup@weintern.example');
    cy.contains('button', 'Send 2 invites').click();
    cy.get('ul[aria-label="Invitation results"] > li').should('have.length', 2);
    cy.get('li[data-status=invited]').should('contain.text', 'fresh@weintern.example').and('contain.text', 'Invited');
    cy.get('li[data-status=already_invited]').should('contain.text', 'dup@weintern.example').and('contain.text', 'no new email sent');
    cy.contains('button', 'Continue').click();
    cy.contains('h1', 'Start your');
  });
});

// A verification link opens a form; the password chosen there finishes verifying (POST
// /auth/verify { token, password }). Opening the link alone verifies nothing.
function choosePassword(password) {
  cy.contains('h1', 'Choose a password');
  cy.get('input[type=password]').eq(0).type(password, { delay: 0 });
  cy.get('input[type=password]').eq(1).type(password, { delay: 0 });
  cy.contains('button', 'Verify email').click();
}
