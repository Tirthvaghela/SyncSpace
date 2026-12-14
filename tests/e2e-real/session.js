// Shared by the real-backend specs. The API allows 20 sign-ins per 15 minutes from one address
// (server/src/middleware/authRateLimits.js), and every spec signs in from this machine, so each
// person is signed in over the API once per spec and the token is reused (it lasts 15 minutes).
export const API = 'http://localhost:5055';
export const PASSWORD = 'real-backend-e2e-password';

const sessions = new Map();

/** `{ token, userId }` for owner, member or viewer, signing in only the first time. */
export function sessionOf(who) {
  if (sessions.has(who)) return cy.wrap(sessions.get(who), { log: false });
  return cy.request('POST', `${API}/api/auth/login`, { email: `${who}@e2e.test`, password: PASSWORD }).then((res) => {
    const session = { token: res.body.data.accessToken, userId: res.body.data.user.id };
    sessions.set(who, session);
    return session;
  });
}
export const tokenOf = (who) => sessionOf(who).its('token');
export const call = (token, method, path, body) => cy.request({ method, url: `${API}/api${path}`, body, headers: { Authorization: `Bearer ${token}` } });
export const mid = () => `m_e2e_${Math.random().toString(36).slice(2)}`;

/** Signs in through the login page, as a person would. */
export function logIn(who) {
  // cy.request shares the browser's cookies, and the API and app are both on localhost: an API
  // sign-in made by the test would otherwise be resumed by the app as that person.
  cy.clearAllCookies();
  cy.visit('/login');
  // The first page load compiles the app on the Vite dev server: give it time.
  cy.get('input[type=email]', { timeout: 60000 }).type(`${who}@e2e.test`);
  cy.get('input[type=password]').type(PASSWORD);
  cy.contains('button', /^Log in$/).click();
  cy.location('pathname', { timeout: 15000 }).should('eq', '/home');
}
