// Verifying an email sets the password (security review, Phase 2), against the MOCK backend, which
// follows the server (server/src/services/auth/authService.js verifyEmail and resetPassword;
// server/tests/api/verifyOwnership.test.js):
// - POST /auth/verify { token, password }: the password is checked first (400, the link stays
//   usable); then the link is spent; an unknown, used, expired or already-verified link is 410
//   "This link has expired."; otherwise the password is set and the account verified together,
//   every sign-in and every verification and reset link ends, and a new sign-in starts.
// - A reset link proves the address too: a reset also verifies the account.
// Someone may sign up with another person's address and a password of their own; whoever opens
// the link chooses the password, so the one typed at sign-up never survives.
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
  cy.visit(path, { onBeforeLoad(win) { win.localStorage.setItem('syncspace.mock.auto', 'off'); win.localStorage.setItem('syncspace.mock.refresh', 'none'); } });
}
// The app's own mock modules (Vite serves edited files under a new URL).
function app(fn) {
  return cy.window().then({ timeout: 20000 }, async (win) => {
    const loaded = win.performance.getEntriesByType('resource').map((e) => e.name).reverse();
    const load = (path) => new win.Function('url', 'return import(url)')(loaded.find((name) => new URL(name).pathname === path) ?? path);
    const m = { db: await load('/src/mocks/db.js'), server: await load('/src/mocks/server.js') };
    m.read = () => m.db.readDb();
    m.write = (change) => { const db = m.read(); change(db); m.db.writeDb(db); };
    // A request as the browser would send it, signed out: { ok, data } or { ok: false, status, message }.
    m.call = (method, path, body) => {
      try {
        return { ok: true, data: m.server.handle({ method, path, userId: null, simulated: true, body }) };
      } catch (error) {
        return { ok: false, status: error.status, message: error.message };
      }
    };
    m.user = (email) => m.read().users.find((u) => u.email === email);
    m.links = (email, type) => (m.read().authLinks ?? []).filter((l) => l.userId === m.user(email)?.id && l.type === type);
    m.loginStatus = (email, password) => {
      const result = m.call('POST', '/auth/login', { email, password });
      return result.ok ? 200 : result.status;
    };
    return fn(m);
  });
}
function choosePassword(password, confirm = password) {
  cy.get('input[type=password]').eq(0).type(password, { delay: 0 });
  cy.get('input[type=password]').eq(1).type(confirm, { delay: 0 });
  cy.contains('button', 'Verify email').click();
}

const EMAIL = 'owner@team3.dev';
const STRANGERS = 'strangers-password-1'; // typed at sign-up by someone who doesn't own the address
const OWNERS = 'owners-own-password-2'; // chosen by whoever opens the link
const LINK = `verify-${EMAIL}`;
const RULE = 'Use 10 to 256 characters, with a number or symbol.';
const EXPIRED = { ok: false, status: 410, message: 'This link has expired.' };
const SEEDED = 'mimansa@team3.dev'; // verified, in the mock seed
const SEEDED_PASSWORD = 'syncspace-demo';
const strangerSignsUp = (m) => expect(m.call('POST', '/auth/signup', { name: 'Not The Owner', email: EMAIL, password: STRANGERS })).to.deep.equal({ ok: true, data: { email: EMAIL } });

describe('the verification page', () => {
  it('opening the link verifies nothing: it asks for a password', () => {
    visit('/login');
    app(strangerSignsUp);
    visit(`/verify?token=${LINK}`);
    cy.contains('h1', 'Choose a password');
    cy.contains('Choose a password to finish verifying your email.');
    cy.get('input[type=password]').should('have.length', 2);
    cy.get('[aria-label^="Password strength"]');
    cy.contains('button', 'Verify email').should('be.disabled');
    cy.contains('Email verified').should('not.exist');
    app((m) => {
      expect(m.user(EMAIL).verified).to.equal(false);
      expect(m.links(EMAIL, 'verify')).to.have.length(1); // not spent
    });
  });

  it('applies the reset form\'s rules before anything is sent', () => {
    visit('/login');
    app(strangerSignsUp);
    visit(`/verify?token=${LINK}`);
    cy.get('input[type=password]').eq(0).type('short', { delay: 0 }).blur();
    cy.contains('Use 10+ characters with a number or symbol');
    cy.get('input[type=password]').eq(0).clear().type(OWNERS, { delay: 0 });
    cy.get('input[type=password]').eq(1).type('something-else-3', { delay: 0 }).blur();
    cy.contains("Passwords don't match");
    cy.contains('button', 'Verify email').should('be.disabled');
    app((m) => expect(m.links(EMAIL, 'verify')).to.have.length(1));
  });

  it('sign up with A, verify with B: only B logs in', () => {
    visit('/login');
    app(strangerSignsUp);
    visit(`/verify?token=${LINK}`);
    choosePassword(OWNERS);
    cy.contains('h1', 'Email verified');
    cy.contains('button', 'Continue').click();
    cy.location('pathname').should('eq', '/onboarding'); // signed in
    app((m) => {
      expect(m.user(EMAIL)).to.include({ verified: true });
      expect(m.loginStatus(EMAIL, STRANGERS)).to.equal(401);
      expect(m.loginStatus(EMAIL, OWNERS)).to.equal(200);
    });
  });

  it('logging in with B works through the page; A is refused', () => {
    visit('/login');
    app(strangerSignsUp);
    visit(`/verify?token=${LINK}`);
    choosePassword(OWNERS);
    cy.contains('h1', 'Email verified');
    visit('/login');
    cy.get('input[type=email]').type(EMAIL);
    cy.get('input[type=password]').type(STRANGERS);
    cy.contains('button', /log in/i).click();
    cy.contains('[role=alert]', "Email and password don't match.");
    cy.get('input[type=password]').clear().type(OWNERS);
    cy.contains('button', /log in/i).click();
    cy.location('pathname').should('eq', '/onboarding');
  });

  it("a password the server refuses shows its message; the link isn't spent and works on the next try", () => {
    visit('/login');
    app(strangerSignsUp);
    visit(`/verify?token=${LINK}`);
    const tooLong = `${'a'.repeat(250)}-123456`; // passes the form's rules, over the server's 256
    choosePassword(tooLong);
    cy.contains('[role=alert]', RULE);
    cy.contains('h1', 'Choose a password'); // the form stays
    app((m) => {
      expect(m.links(EMAIL, 'verify')).to.have.length(1);
      expect(m.user(EMAIL).verified).to.equal(false);
    });
    cy.get('input[type=password]').eq(0).clear();
    cy.get('input[type=password]').eq(1).clear();
    choosePassword(OWNERS);
    cy.contains('h1', 'Email verified');
    app((m) => expect(m.loginStatus(EMAIL, OWNERS)).to.equal(200));
  });

  it('sends one request even when Verify is pressed twice', () => {
    visit('/login');
    app(strangerSignsUp);
    visit(`/verify?token=${LINK}`);
    cy.get('input[type=password]').eq(0).type(OWNERS, { delay: 0 });
    cy.get('input[type=password]').eq(1).type(OWNERS, { delay: 0 });
    cy.contains('button', 'Verify email').should('be.enabled'); // Enter submits only once the form is valid
    cy.get('input[type=password]').eq(1).type('{enter}{enter}', { delay: 0 });
    cy.contains('h1', 'Email verified');
    app((m) => {
      const id = m.user(EMAIL).id;
      expect(m.read().sessions.filter((s) => s.userId === id && !s.revoked)).to.have.length(1);
    });
  });

  it('a used link shows the expired page after the password is chosen, and sends nothing more', () => {
    visit('/login');
    app(strangerSignsUp);
    visit(`/verify?token=${LINK}`);
    choosePassword(OWNERS);
    cy.contains('h1', 'Email verified');
    visit(`/verify?token=${LINK}`);
    choosePassword('someone-elses-pass-3');
    cy.contains('h1', 'Link expired');
    cy.contains('[role=alert]', 'This link has expired.');
    cy.get('input[type=password]').should('not.exist'); // no second try with the same link
    cy.contains('button', 'Send a new link');
    app((m) => expect(m.loginStatus(EMAIL, OWNERS)).to.equal(200)); // the password stayed
  });

  it('an expired link shows the expired page', () => {
    visit('/login');
    app((m) => {
      strangerSignsUp(m);
      m.write((db) => { db.authLinks.forEach((l) => { l.expiresAt = Date.now() - 1000; }); });
    });
    visit(`/verify?token=${LINK}`);
    choosePassword(OWNERS);
    cy.contains('h1', 'Link expired');
    cy.contains('Verification links work for 24 hours.');
    app((m) => expect(m.user(EMAIL).verified).to.equal(false));
  });

  it('verifying ends earlier sign-ins and every verification and reset link', () => {
    visit('/login');
    app((m) => {
      strangerSignsUp(m);
      m.call('POST', '/auth/verify/resend', { email: EMAIL });
      m.call('POST', '/auth/forgot', { email: EMAIL }); // anyone can ask; the links go to the owner
      m.call('POST', '/auth/forgot', { email: EMAIL });
      expect(m.links(EMAIL, 'verify')).to.have.length(2);
      expect(m.links(EMAIL, 'reset')).to.have.length(2);
      const id = m.user(EMAIL).id;
      m.write((db) => { db.sessions = [...(db.sessions ?? []), { id: 'e'.repeat(64), userId: id, signedInAt: '2026-12-01T09:00:00.000Z', lastActiveAt: '2026-12-01T09:00:00.000Z', revoked: false }]; });
    });
    visit(`/verify?token=${LINK}`);
    choosePassword(OWNERS);
    cy.contains('h1', 'Email verified');
    app((m) => {
      const id = m.user(EMAIL).id;
      expect(m.links(EMAIL, 'verify')).to.have.length(0);
      expect(m.links(EMAIL, 'reset')).to.have.length(0);
      const sessions = m.read().sessions.filter((s) => s.userId === id);
      expect(sessions.find((s) => s.id === 'e'.repeat(64)).revoked).to.equal(true);
      expect(sessions.filter((s) => !s.revoked)).to.have.length(1); // only the new one
      expect(m.call('POST', '/auth/verify', { token: `${LINK}~2`, password: STRANGERS })).to.deep.equal(EXPIRED);
      expect(m.call('POST', '/auth/reset', { token: `reset-${EMAIL}`, password: STRANGERS })).to.deep.equal({ ok: false, status: 410, message: 'This link has expired. Request a new one.' });
    });
  });
});

describe('the mock answers as the server does', () => {
  it('POST /auth/verify: 400 before the link is spent, 410 for unusable links, 200 { accessToken, user }', () => {
    visit('/login');
    app((m) => {
      strangerSignsUp(m);
      expect(m.call('POST', '/auth/verify', { token: LINK })).to.deep.equal({ ok: false, status: 400, message: RULE });
      expect(m.call('POST', '/auth/verify', { token: LINK, password: 'short-1' })).to.deep.equal({ ok: false, status: 400, message: RULE });
      expect(m.call('POST', '/auth/verify', { token: LINK, password: 'onlyletterslong' })).to.deep.equal({ ok: false, status: 400, message: RULE });
      expect(m.call('POST', '/auth/verify', { token: LINK, password: { $ne: null } })).to.deep.equal({ ok: false, status: 400, message: 'Check the form and try again.' });
      expect(m.links(EMAIL, 'verify')).to.have.length(1); // none of those spent it
      expect(m.call('POST', '/auth/verify', { token: 'verify-nobody@team3.dev', password: OWNERS })).to.deep.equal(EXPIRED);
      const ok = m.call('POST', '/auth/verify', { token: LINK, password: OWNERS });
      expect(ok.ok).to.equal(true);
      expect(Object.keys(ok.data).sort()).to.deep.equal(['accessToken', 'user']);
      expect(ok.data.user).to.include({ email: EMAIL });
      expect(ok.data.user).not.to.have.property('password');
      expect(m.call('POST', '/auth/verify', { token: LINK, password: OWNERS })).to.deep.equal(EXPIRED); // single-use
    });
  });

  it("an old link for a verified account changes nothing: 410, the password and sign-ins stay", () => {
    visit('/login');
    app((m) => {
      const id = m.user(SEEDED).id;
      m.write((db) => {
        db.authLinks = [...(db.authLinks ?? []), { type: 'verify', userId: id, token: `verify-${SEEDED}`, expiresAt: Date.now() + 3_600_000 }];
        db.sessions = [...(db.sessions ?? []), { id: 'f'.repeat(64), userId: id, signedInAt: '2026-12-01T09:00:00.000Z', lastActiveAt: '2026-12-01T09:00:00.000Z', revoked: false }];
      });
      expect(m.call('POST', '/auth/verify', { token: `verify-${SEEDED}`, password: STRANGERS })).to.deep.equal(EXPIRED);
      expect(m.links(SEEDED, 'verify')).to.have.length(0);
      expect(m.read().sessions.find((s) => s.id === 'f'.repeat(64)).revoked).to.equal(false);
      expect(m.loginStatus(SEEDED, STRANGERS)).to.equal(401);
      expect(m.loginStatus(SEEDED, SEEDED_PASSWORD)).to.equal(200);
    });
  });

  it('a reset verifies an unverified account, with the new password, and ends its verification links and sign-ins', () => {
    visit('/login');
    app((m) => {
      strangerSignsUp(m);
      m.call('POST', '/auth/forgot', { email: EMAIL });
      const id = m.user(EMAIL).id;
      m.write((db) => { db.sessions = [...(db.sessions ?? []), { id: 'd'.repeat(64), userId: id, signedInAt: '2026-12-01T09:00:00.000Z', lastActiveAt: '2026-12-01T09:00:00.000Z', revoked: false }]; });
    });
    visit(`/reset/reset-${EMAIL}`);
    cy.get('input[type=password]').eq(0).type(OWNERS, { delay: 0 });
    cy.get('input[type=password]').eq(1).type(OWNERS, { delay: 0 });
    cy.contains('button', 'Update password').click();
    cy.contains('h1', 'Password updated');
    app((m) => {
      expect(m.user(EMAIL).verified).to.equal(true);
      expect(m.links(EMAIL, 'verify')).to.have.length(0);
      expect(m.links(EMAIL, 'reset')).to.have.length(0);
      expect(m.read().sessions.find((s) => s.id === 'd'.repeat(64)).revoked).to.equal(true);
      expect(m.call('POST', '/auth/verify', { token: LINK, password: STRANGERS })).to.deep.equal(EXPIRED);
      expect(m.loginStatus(EMAIL, STRANGERS)).to.equal(401);
      expect(m.loginStatus(EMAIL, OWNERS)).to.equal(200);
    });
  });

  it('a verified account still resets as before, and stays verified', () => {
    visit('/login');
    app((m) => m.call('POST', '/auth/forgot', { email: SEEDED }));
    visit(`/reset/reset-${SEEDED}`);
    cy.get('input[type=password]').eq(0).type('after-reset-pass-5', { delay: 0 });
    cy.get('input[type=password]').eq(1).type('after-reset-pass-5', { delay: 0 });
    cy.contains('button', 'Update password').click();
    cy.contains('h1', 'Password updated');
    app((m) => {
      expect(m.user(SEEDED).verified).to.equal(true);
      expect(m.loginStatus(SEEDED, SEEDED_PASSWORD)).to.equal(401);
      expect(m.loginStatus(SEEDED, 'after-reset-pass-5')).to.equal(200);
    });
  });

  it('the H1 limits are unchanged: verify shares the 20-a-quarter-hour link limit with reset', () => {
    visit('/login');
    app((m) => {
      for (let i = 0; i < 20; i += 1) expect(m.call('POST', '/auth/verify', { token: `verify-nobody${i}@team3.dev`, password: OWNERS })).to.deep.equal(EXPIRED);
      expect(m.call('POST', '/auth/verify', { token: LINK, password: OWNERS })).to.deep.equal({ ok: false, status: 429, message: 'Too many requests. Please try again later.' });
      expect(m.call('POST', '/auth/reset', { token: `reset-${EMAIL}`, password: OWNERS }).status).to.equal(429);
    });
  });
});

describe('an invitation, after someone else signed up with the address', () => {
  it('the real owner signs up from the invitation, opens the link, chooses their own password and joins', () => {
    const INVITED = 'qa.intern@weintern.example'; // the mock seed's demo invitation
    visit('/invite/demo-invite');
    app((m) => expect(m.call('POST', '/auth/signup', { name: 'Not The Owner', email: INVITED, password: STRANGERS }).ok).to.equal(true));
    visit('/invite/demo-invite');
    cy.contains('button', `Create one with ${INVITED}`).click();
    cy.location('pathname').should('eq', '/signup');
    cy.get('input').eq(0).type('Quinn Intern');
    cy.get('input[type=password]').type(OWNERS, { delay: 0 });
    cy.contains('button', 'Create account').click();
    cy.contains(`Check ${INVITED} for a verification link`); // the same page as for a new address
    // The link in the owner's inbox is the one the stranger's sign-up sent.
    visit(`/verify?token=verify-${INVITED}`);
    choosePassword(OWNERS);
    cy.contains('h1', 'Email verified');
    cy.contains('button', 'Continue to your invitation').click();
    cy.location('pathname').should('eq', '/invite/demo-invite');
    cy.contains('button', 'Accept and join').click();
    cy.location('pathname').should('eq', '/home');
    app((m) => {
      const quinn = m.user(INVITED);
      expect(m.read().memberships.filter((x) => x.userId === quinn.id)).to.deep.equal([{ userId: quinn.id, workspaceId: 'team-3', role: 'member' }]);
      expect(m.loginStatus(INVITED, STRANGERS)).to.equal(401); // the stranger can't get in
      expect(m.loginStatus(INVITED, OWNERS)).to.equal(200);
    });
  });
});
