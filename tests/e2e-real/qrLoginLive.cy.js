// QR sign-in in a real browser against the REAL backend (tests/e2e-real/run.mjs starts it, with
// the throwaway scratch database and no Redis): the desktop shows a code from POST /api/auth/qr,
// the "phone" (the seeded owner, signed in over the API) scans and approves it, and the browser
// is signed in with the normal refresh cookie.
//
// The first test stops the browser's own polling (its setInterval is frozen with cy.clock; the
// socket uses setTimeout, which runs), so the browser can only learn of the scan and the approval
// through the "/qr-login" socket: that proves the socket path works in a browser. The events only
// make it ask, so every answer it acts on still comes from the real API (POST /api/auth/qr/claim).
//
// Log-ins used: 2 (the owner once over the API, the member once through the QR panel's password
// form). Run on its own if other specs have used up the 20 per 15 minutes:
//
//   E2E_EXTRA_CONFIG="specPattern=../tests/e2e-real/qrLoginLive.cy.js" node tests/e2e-real/run.mjs
import { API, PASSWORD, tokenOf } from './session.js';

const phone = (token, path, body) => cy.request({ method: 'POST', url: `${API}/api/auth/qr/${path}`, body, headers: { Authorization: `Bearer ${token}` }, failOnStatusCode: false });
const refreshCookie = () => cy.getCookies().then((cookies) => cookies.find((c) => c.name === 'syncspace_refresh') ?? null);

// Shows the QR code on /login and resolves the code the real API issued for it: { token, secret,
// matchCode }. In development React runs effects twice (StrictMode), so the page may ask twice and
// cancel the first.
function showCode() {
  const codes = [];
  cy.intercept('POST', '**/api/auth/qr', (req) => { req.continue((res) => { if (res.statusCode === 201) codes.push(res.body.data); }); });
  cy.clearAllCookies();
  cy.visit('/login?with=qr');
  cy.get('[data-qr-svg]', { timeout: 60000 }).should('be.visible');
  // The one whose number is on screen (the two answers may arrive in either order).
  return cy.get('[data-testid=qr-match-code]').should(($el) => {
    expect(codes.some((c) => $el.text().endsWith(String(c.matchCode))), 'a code issued for what is shown').to.equal(true);
  }).then(($el) => codes.filter((c) => $el.text().endsWith(String(c.matchCode))).at(-1));
}

describe('QR sign-in against the real backend', () => {
  it('scan and approve on the phone: the browser hears it over the socket and signs in as the approver', () => {
    tokenOf('owner').then((ownerToken) => {
      cy.clock(Date.now(), ['setInterval', 'clearInterval']); // no polling: only the socket can prompt a check
      showCode().then((code) => {
        // The socket connects just after the code appears; events are not replayed, and polling is
        // held back here, so give it time to join before the phone acts.
        cy.wait(2000);
        phone(ownerToken, 'scan', { token: code.token }).then((res) => {
          expect(res.status).to.equal(200);
          expect(res.body.data.choices).to.include(code.matchCode);
          expect(res.body.data.device).to.match(/ on /);
        });
        cy.get('[data-login-status]', { timeout: 5000 }).should('contain.text', 'Scanned on your other device');
        phone(ownerToken, 'approve', { token: code.token, code: code.matchCode }).its('status').should('equal', 200);
        cy.location('pathname', { timeout: 15000 }).should('eq', '/home');
        refreshCookie().should('not.equal', null);
        // A normal sign-in: a reload resumes it from the refresh cookie.
        cy.reload();
        cy.location('pathname', { timeout: 20000 }).should('eq', '/home');
        cy.request({ method: 'POST', url: `${API}/api/auth/qr/claim`, body: { secret: code.secret }, headers: { Origin: Cypress.config('baseUrl') } })
          .its('body.data').should('deep.equal', { status: 'expired' }); // spent
        phone(ownerToken, 'scan', { token: code.token }).its('status').should('equal', 410);
      });
    });
  });

  it('a wrong number never signs the browser in; the QR token alone is useless', () => {
    tokenOf('owner').then((ownerToken) => {
      showCode().then((code) => {
        phone(ownerToken, 'scan', { token: code.token }).its('status').should('equal', 200);
        const wrong = code.matchCode === 99 ? 98 : code.matchCode + 1;
        // One wrong number cancels the request; the right one afterwards does nothing.
        phone(ownerToken, 'approve', { token: code.token, code: wrong }).its('status').should('equal', 410);
        phone(ownerToken, 'approve', { token: code.token, code: code.matchCode }).its('status').should('equal', 410);
        cy.contains('[data-login-status]', 'denied or cancelled', { timeout: 6000 });
        cy.request({ method: 'POST', url: `${API}/api/auth/qr/claim`, body: { secret: code.token }, headers: { Origin: Cypress.config('baseUrl') } })
          .its('body.data').should('deep.equal', { status: 'expired' });
        cy.wait(2500); // one polling round
        cy.location('pathname').should('eq', '/login');
        refreshCookie().should('equal', null);
      });
    });
  });

  it('leaving the QR code cancels it on the server', () => {
    tokenOf('owner').then((ownerToken) => {
      showCode().then((code) => {
        cy.intercept('POST', '**/api/auth/qr/cancel').as('cancel');
        cy.contains('button', 'Back to email and password').click();
        cy.wait('@cancel').its('response.statusCode').should('equal', 200);
        phone(ownerToken, 'scan', { token: code.token }).its('status').should('equal', 410);
      });
    });
  });

  it('the password form inside the QR panel signs in for real', () => {
    showCode().then(() => {
      cy.contains('button', 'Use password instead').click();
      cy.get('form[aria-label="Password sign-in"]').within(() => {
        cy.get('input[name=email]').type('member@e2e.test');
        cy.get('input[name=password]').type(PASSWORD);
        cy.contains('button', 'Sign in').click();
      });
      cy.location('pathname', { timeout: 15000 }).should('eq', '/home');
      refreshCookie().should('not.equal', null);
    });
  });
});
