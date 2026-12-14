// Verifying an email with a password of your own, in a real browser against the REAL backend
// (tests/e2e-real/run.mjs starts it, with the throwaway scratch database). Security review
// Phases 1 and 2: opening the link verifies nothing; the person holding it chooses the password,
// sent with the link as POST /api/auth/verify { token, password }; a password typed at sign-up
// (possibly by someone else who used this address) stops working.
//
// The scratch server runs in development with no email provider, so emails stay in its in-memory
// outbox (GET /api/dev/emails, development only): the token is read from the real email there,
// and no email is ever sent.
//
// Log-ins used here: 6 of the API's 20 per 15 minutes from this machine (session.js). The other
// specs use the rest, so in a run with them the first log-in here gets 429: run it on its own
// (each run starts a new API, with new counts):
//
//   E2E_EXTRA_CONFIG="specPattern=../tests/e2e-real/verifyPasswordLive.cy.js" node tests/e2e-real/run.mjs
//
// It creates its own person and uses none of the seeded ones.
import { API } from './session.js';

const EMAIL = `verify.${Date.now()}@e2e.test`;
const SIGNUP_PASSWORD = 'password-a-from-signup-1'; // A: typed at sign-up
const CHOSEN_PASSWORD = 'password-b-from-the-link-2'; // B: chosen on the verification page
const RULE = 'Use 10 to 256 characters, with a number or symbol.';
// Passes the form's own rules (10+ characters with a number or symbol) but not the server's
// 256-character limit, so the server is the one that refuses it.
const TOO_LONG = `${'a'.repeat(250)}-123456`;

// The token in the newest verification email to `email`, from the scratch server's outbox. The
// email is sent after sign-up answers, so wait for it.
function verificationToken(email, attempt = 0) {
  return cy.request(`${API}/api/dev/emails`).then(({ body }) => {
    const mail = body.data.filter((m) => m.to === email && m.subject === 'Verify your SyncSpace email').at(-1);
    if (mail) return /\/verify\?token=([\w-]+)/.exec(mail.text)[1];
    if (attempt >= 40) throw new Error(`No verification email for ${email}`);
    return cy.wait(250, { log: false }).then(() => verificationToken(email, attempt + 1));
  });
}
const apiLogin = (password) => cy.request({ method: 'POST', url: `${API}/api/auth/login`, body: { email: EMAIL, password }, failOnStatusCode: false });
const expectUnverified = () => apiLogin(SIGNUP_PASSWORD).then((res) => {
  expect(res.status, 'log-in before verification').to.equal(403);
  expect(res.body).to.deep.equal({ success: false, message: 'Verify your email before logging in.', data: { unverified: true } });
  expect(res.headers['set-cookie'], 'no session for an unverified account').to.equal(undefined);
});
// null when there is none (a .then that returns undefined would pass the cookie list on instead).
const refreshCookie = () => cy.getCookies().then((cookies) => cookies.find((c) => c.name === 'syncspace_refresh') ?? null);
function typePassword(password) {
  cy.get('input[type=password]').eq(0).clear().type(password, { delay: 0 });
  cy.get('input[type=password]').eq(1).clear().type(password, { delay: 0 });
  cy.contains('button', 'Verify email').should('be.enabled').click();
}
function logInThroughPage(password) {
  cy.visit('/login');
  cy.get('input[type=email]', { timeout: 60000 }).type(EMAIL);
  cy.get('input[type=password]').type(password, { delay: 0 });
  cy.contains('button', /^Log in$/).click();
}

describe('verify with a password, against the real API', () => {
  it('sign up with A, open the real link, get a 400, then verify with B: only B logs in, and the link works once', () => {
    cy.clearAllCookies();

    // 1. Sign up with password A through the page.
    cy.visit('/signup');
    cy.get('input', { timeout: 60000 }).eq(0).type('Verify Live');
    cy.get('input').eq(1).type(EMAIL);
    cy.get('input').eq(2).type(SIGNUP_PASSWORD, { delay: 0 });
    cy.intercept('POST', `${API}/api/auth/signup`).as('signup');
    cy.contains('button', 'Create account').click();
    cy.wait('@signup').then(({ request, response }) => {
      expect(request.body).to.deep.equal({ name: 'Verify Live', email: EMAIL, password: SIGNUP_PASSWORD });
      expect(response.statusCode, JSON.stringify(response.body)).to.equal(201);
      expect(response.body.data).to.deep.equal({ email: EMAIL });
    });
    // The verify page's code is compiled by the Vite dev server on first use: allow for it.
    cy.location('pathname', { timeout: 60000 }).should('eq', '/verify');
    cy.contains(`Check ${EMAIL} for a verification link`);
    cy.window().then((win) => expect(win.localStorage.getItem('syncspace.mock.db.v1'), 'no mock database').to.equal(null));

    // 2. The real token, from the real email. 3. Password A can't log in yet.
    verificationToken(EMAIL).then((token) => {
      expect(token).to.match(/^[\w-]{40,}$/); // a random token, not a mock "verify-<email>"
      expectUnverified();

      // 4–6. Opening the link sends nothing and verifies nothing; it asks for a password.
      cy.intercept('POST', `${API}/api/auth/verify`).as('verify');
      cy.visit(`/verify?token=${token}`);
      cy.contains('h1', 'Choose a password', { timeout: 60000 });
      cy.contains('Choose a password to finish verifying your email.');
      cy.get('input[type=password]').should('have.length', 2);
      cy.wait(1500); // time for any request the page might make on its own
      cy.get('@verify.all').should('have.length', 0);
      expectUnverified();

      // 7–8. A password the server refuses: 400 with its message; the form stays, the link isn't spent.
      typePassword(TOO_LONG);
      cy.wait('@verify').then(({ request, response }) => {
        expect(request.url).to.equal(`${API}/api/auth/verify`);
        expect(request.body).to.deep.equal({ token, password: TOO_LONG });
        expect(response.statusCode).to.equal(400);
        expect(response.body).to.deep.include({ success: false, message: RULE });
        expect(response.headers['set-cookie']).to.equal(undefined);
      });
      cy.contains('[role=alert]', RULE);
      cy.contains('h1', 'Choose a password');
      expectUnverified();

      // 9–10. Password B, with the same link: verified and signed in.
      typePassword(CHOSEN_PASSWORD);
      cy.wait('@verify').then(({ request, response }) => {
        expect(request.body).to.deep.equal({ token, password: CHOSEN_PASSWORD });
        expect(response.statusCode).to.equal(200);
        expect(response.body.success).to.equal(true);
        expect(Object.keys(response.body.data).sort()).to.deep.equal(['accessToken', 'user']);
        expect(response.body.data.accessToken).to.be.a('string').and.not.be.empty;
        expect(response.body.data.user).to.include({ email: EMAIL, name: 'Verify Live' });
        expect(JSON.stringify(response.body)).not.to.contain(CHOSEN_PASSWORD);
      });
      cy.contains('h1', 'Email verified');
      refreshCookie().then((cookie) => {
        expect(cookie, 'refresh cookie').to.exist;
        expect(cookie).to.include({ httpOnly: true, path: '/api/auth', sameSite: 'strict' });
      });
      cy.contains('button', /^Continue$/).click();
      cy.location('pathname').should('eq', '/onboarding');

      // The session survives a reload: the app signs in again from the refresh cookie alone.
      cy.reload();
      cy.contains('label', 'Workspace name', { timeout: 30000 });
      cy.location('pathname').should('eq', '/onboarding');

      // A workspace, so the app shell (and its Log out) opens.
      cy.contains('label', 'Workspace name').parent().next('input').type('Verify Live Team');
      cy.contains('button', 'Create workspace').click();
      cy.contains('button', 'Skip for now', { timeout: 15000 }).click();
      cy.visit('/home');
      cy.location('pathname', { timeout: 30000 }).should('eq', '/home');

      // 11. Log out; the ended sign-in's refresh token no longer works.
      refreshCookie().then((cookie) => {
        cy.get('[aria-label^="Account"]').click();
        cy.contains('button', 'Log out').click();
        cy.location('pathname').should('eq', '/login');
        refreshCookie().should('equal', null);
        cy.request({ method: 'POST', url: `${API}/api/auth/refresh`, headers: { Cookie: `syncspace_refresh=${cookie.value}` }, failOnStatusCode: false })
          .its('status').should('equal', 401);
      });

      // 12. Password A is refused.
      logInThroughPage(SIGNUP_PASSWORD);
      cy.contains('[role=alert]', "Email and password don't match.");
      cy.location('pathname').should('eq', '/login');

      // 13. Password B works.
      cy.get('input[type=password]').clear().type(CHOSEN_PASSWORD, { delay: 0 });
      cy.contains('button', /^Log in$/).click();
      cy.location('pathname', { timeout: 15000 }).should('eq', '/home');

      // The link worked once: a second use is 410 and changes no password.
      cy.request({ method: 'POST', url: `${API}/api/auth/verify`, body: { token, password: 'someone-elses-pass-3' }, failOnStatusCode: false }).then((res) => {
        expect(res.status).to.equal(410);
        expect(res.body).to.deep.equal({ success: false, message: 'This link has expired.' });
      });
      apiLogin('someone-elses-pass-3').its('status').should('equal', 401);
    });
  });
});
