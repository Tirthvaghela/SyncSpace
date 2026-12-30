// QR sign-in in the browser against the MOCK backend (client/src/features/auth/QrSignIn.jsx,
// QrApprovePage.jsx, components/ui/QrCodeScanLogin.jsx; mock: client/src/mocks/handlers/auth.js,
// which follows server/src/services/auth/qrLogin.js). The phone is played through the mock
// server as another signed-in person. The real flow, sockets and Redis are covered by
// server/tests/api/qrLogin.test.js and server/tests/realtime/redisAdapter.test.js.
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

const EMAIL = 'priyanka@team3.dev';
const PASSWORD = 'syncspace-demo';

function visit(path, { signedIn = false } = {}) {
  cy.visit(path, {
    onBeforeLoad(win) {
      win.localStorage.setItem('syncspace.mock.auto', 'off');
      if (!signedIn) win.localStorage.setItem('syncspace.mock.refresh', 'none');
    },
  });
}
// The app's own mock modules (Vite serves edited files under a new URL).
function app(fn) {
  return cy.window().then({ timeout: 20000 }, async (win) => {
    const loaded = win.performance.getEntriesByType('resource').map((e) => e.name).reverse();
    const load = (path) => new win.Function('url', 'return import(url)')(loaded.find((name) => new URL(name).pathname === path) ?? path);
    const m = { db: await load('/src/mocks/db.js'), server: await load('/src/mocks/server.js') };
    m.read = () => m.db.readDb();
    m.write = (change) => { const db = m.read(); change(db); m.db.writeDb(db); };
    m.user = (email) => m.read().users.find((u) => u.email === email);
    m.latest = () => m.read().qrLogins?.at(-1);
    // The phone: a request by a signed-in person. { ok, data } or { ok: false, status, message }.
    m.phone = (email, path, body) => {
      try {
        return { ok: true, data: m.server.handle({ method: 'POST', path, userId: m.user(email).id, simulated: true, body }) };
      } catch (error) {
        return { ok: false, status: error.status, message: error.message };
      }
    };
    return fn(m);
  });
}
const qrShown = () => cy.get('[data-qr-svg]', { timeout: 10000 }).should('be.visible');

describe('Login page', () => {
  it('offers QR sign-in next to the normal form, and back again', () => {
    visit('/login');
    cy.contains('h1', 'Welcome back');
    cy.get('input[type=email]').should('be.visible');
    cy.contains('button', 'Sign in with a QR code').click();
    cy.location('search').should('eq', '?with=qr');
    cy.contains('h1', 'Sign in with a QR code');
    qrShown();
    cy.get('[data-qr-svg] rect').its('length').should('be.greaterThan', 100);
    cy.get('[data-countdown]').should('contain.text', 'Expires in');
    cy.get('[data-testid=qr-match-code]').invoke('text').should('match', /pick\s*\d{2}$/);
    app((m) => {
      const attempt = m.latest();
      expect(attempt.status).to.equal('waiting');
      cy.get('[data-testid=qr-match-code]').should('contain.text', String(attempt.matchCode));
      cy.contains('li', `Pick ${attempt.matchCode} there and approve`);
    });
    cy.contains('button', 'Back to email and password').click();
    cy.location('search').should('eq', '');
    cy.get('input[type=email]').should('be.visible');
    // Leaving the QR code cancels it on the server.
    app((m) => cy.wrap(m).should((mock) => expect(mock.latest().status).to.equal('denied')));
  });

  it('scan and approve on the phone signs this browser in, as the approver', () => {
    visit('/login?with=qr');
    qrShown();
    app((m) => {
      const { token, matchCode } = m.latest();
      const scan = m.phone(EMAIL, '/auth/qr/scan', { token });
      expect(scan.ok).to.equal(true);
      expect(scan.data.choices).to.include(matchCode);
      cy.get('[data-login-status]', { timeout: 6000 }).should('contain.text', 'Scanned on your other device');
      cy.then(() => expect(m.phone(EMAIL, '/auth/qr/approve', { token, code: matchCode }).ok).to.equal(true));
    });
    cy.location('pathname', { timeout: 8000 }).should('not.eq', '/login');
    app((m) => { expect(m.latest().status).to.equal('consumed'); });
    // A used code is spent: the phone cannot approve it again.
    app((m) => { expect(m.phone(EMAIL, '/auth/qr/scan', { token: m.latest().token }).status).to.equal(410); });
  });

  it('a denied code says so and offers a fresh one, which is a new code', () => {
    visit('/login?with=qr');
    qrShown();
    app((m) => {
      const first = m.latest();
      m.phone(EMAIL, '/auth/qr/scan', { token: first.token });
      m.phone(EMAIL, '/auth/qr/deny', { token: first.token });
      cy.get('[data-login-status]', { timeout: 6000 }).should('contain.text', 'denied or cancelled');
      cy.contains('button', 'Refresh code').click();
      qrShown();
      cy.get('[data-countdown]').should('contain.text', 'Expires in');
      cy.wrap(m).should((mock) => expect(mock.latest().token).to.not.equal(first.token));
    });
  });

  it('an expired code can be refreshed', () => {
    visit('/login?with=qr');
    qrShown();
    app((m) => {
      m.write((db) => { db.qrLogins.at(-1).expiresAt = Date.now() - 1000; });
      cy.get('[data-refresh]', { timeout: 6000 }).should('be.visible');
      cy.get('[data-login-status]').should('contain.text', 'Code expired');
      cy.get('[data-refresh]').click();
      cy.get('[data-countdown]').should('contain.text', 'Expires in');
      cy.then(() => expect(m.latest().status).to.equal('waiting'));
    });
  });

  it('the password form inside the QR panel: errors, show/hide, then signs in', () => {
    visit('/login?with=qr');
    qrShown();
    cy.contains('button', 'Use password instead').click();
    cy.get('form[aria-label="Password sign-in"]').within(() => {
      cy.get('input[name=email]').should('be.focused').type(EMAIL);
      cy.get('input[name=password]').type('wrong-password-1');
      cy.get('button[aria-label="Show password"]').click();
      cy.get('input[name=password]').should('have.attr', 'type', 'text');
      cy.contains('button', 'Sign in').click();
      cy.get('[role=alert]').should('contain.text', "Email and password don't match.");
      cy.get('input[name=password]').clear().type(PASSWORD);
      cy.contains('button', 'Sign in').click();
    });
    cy.location('pathname', { timeout: 8000 }).should('not.eq', '/login');
  });

  it('approved in the last second: when the countdown ends here it still collects the sign-in', () => {
    cy.clock(Date.now(), ['Date']); // only the date moves on; timers run as usual
    visit('/login?with=qr');
    qrShown();
    app((m) => {
      const { token, matchCode } = m.latest();
      cy.tick(89_000);
      cy.get('[data-countdown]').should('contain.text', 'Expires in 1s');
      cy.then(() => {
        expect(m.phone(EMAIL, '/auth/qr/scan', { token }).ok).to.equal(true);
        expect(m.phone(EMAIL, '/auth/qr/approve', { token, code: matchCode }).ok).to.equal(true);
      });
      cy.tick(2_000); // the countdown here ends before the next regular check
    });
    cy.location('pathname', { timeout: 8000 }).should('not.eq', '/login');
    app((m) => { expect(m.latest().status).to.equal('consumed'); });
  });

  it('closing or reloading the tab cancels the code on the server', () => {
    // QrSignIn adds its pagehide listener in an effect, just after the code is painted: on a busy
    // machine the code can be visible a moment before. Close the tab only once it listens.
    let listening = false;
    cy.on('window:before:load', (win) => {
      const add = win.addEventListener;
      win.addEventListener = function addEventListener(type, ...rest) {
        if (type === 'pagehide' && /QrSignIn/.test(new Error().stack)) listening = true;
        return add.call(this, type, ...rest);
      };
    });
    visit('/login?with=qr');
    qrShown();
    cy.wrap(null).should(() => expect(listening, 'the QR sign-in listens for the tab closing').to.equal(true));
    cy.window().then((win) => win.dispatchEvent(new win.Event('pagehide')));
    app((m) => cy.wrap(m).should((mock) => expect(mock.latest().status).to.equal('denied')));
  });

  it('the normal log-in still works', () => {
    visit('/login');
    cy.get('input[type=email]').type(EMAIL);
    cy.get('input[autocomplete=current-password]').type(PASSWORD);
    cy.contains('button', /^Log in$/).click();
    cy.location('pathname').should('not.eq', '/login');
  });
});

describe('Registration page', () => {
  it('has no QR sign-in: no button, no link, no code asked for, even with ?with=qr', () => {
    for (const path of ['/signup', '/signup?with=qr']) {
      visit(path);
      cy.contains('h1', 'Create your account');
      cy.get('input[autocomplete=name]').should('be.visible');
      cy.get('main, body').first().invoke('text').should('not.match', /QR/i);
      cy.get('a[href*="with=qr"], a[href^="/qr"], [data-qr-svg]').should('not.exist');
      cy.contains('button', /QR/i).should('not.exist');
      app((m) => { expect(m.read().qrLogins ?? []).to.have.length(0); });
    }
    // Its "Log in" link leads to the log-in page, where QR sign-in is.
    cy.contains('a', 'Log in').click();
    cy.contains('button', 'Sign in with a QR code');
  });

  it('registering still works as before', () => {
    visit('/signup');
    cy.get('input[autocomplete=name]').type('New Person');
    cy.get('input[type=email]').type('new.person@team3.dev');
    cy.get('input[autocomplete=new-password]').type('a-long-password-1');
    cy.contains('button', 'Create account').click();
    cy.location('pathname').should('eq', '/verify');
  });
});

describe('Approving on the phone (/qr)', () => {
  // A code asked for by "another browser": created straight on the mock server.
  const newCode = (m) => m.server.handle({ method: 'POST', path: '/auth/qr', userId: null, simulated: true, body: null });

  it('shows the request, the number to pick and approves; the token leaves the URL', () => {
    visit('/login', { signedIn: true });
    app((m) => {
      const code = newCode(m);
      cy.visit(`/qr#t=${code.token}`);
      cy.location('hash').should('eq', '');
      cy.contains('h1', 'Sign in on another device?');
      cy.get('[data-testid=qr-request]').should('contain.text', 'Chrome on Windows');
      cy.get('[role=group] button').should('have.length', 3);
      cy.contains('[role=group] button', String(code.matchCode)).click();
      cy.contains('h1', 'Approved');
      cy.then(() => expect(m.read().qrLogins.find((q) => q.token === code.token).status).to.equal('approved'));
    });
  });

  it('a wrong number cancels the request at once, so trying each number never approves', () => {
    visit('/login', { signedIn: true });
    app((m) => {
      const code = newCode(m);
      cy.visit(`/qr#t=${code.token}`);
      cy.get('[role=group] button').should('have.length', 3);
      cy.then(() => {
        const wrong = m.read().qrLogins.find((q) => q.token === code.token).choices.filter((c) => c !== code.matchCode);
        cy.contains('[role=group] button', String(wrong[0])).click();
        cy.contains('h1', "Can't use this code");
        cy.contains('This sign-in was cancelled for your safety');
        cy.then(() => expect(m.read().qrLogins.find((q) => q.token === code.token).status).to.equal('denied'));
        // The right number afterwards does nothing.
        cy.then(() => expect(m.phone(EMAIL, '/auth/qr/approve', { token: code.token, code: code.matchCode }).status).to.equal(410));
      });
    });
  });

  it('denying', () => {
    visit('/login', { signedIn: true });
    app((m) => {
      const code = newCode(m);
      cy.visit(`/qr#t=${code.token}`);
      cy.contains('button', "Deny, this wasn't me").click();
      cy.contains('h1', 'Sign-in denied');
      cy.then(() => expect(m.read().qrLogins.find((q) => q.token === code.token).status).to.equal('denied'));
    });
  });

  const signedOut = { onBeforeLoad(win) { win.localStorage.setItem('syncspace.mock.refresh', 'none'); } };
  const logIn = () => {
    cy.get('input[type=email]').type(EMAIL);
    cy.get('input[autocomplete=current-password]').type(PASSWORD);
    cy.contains('button', /^Log in$/).click();
  };
  const approveNote = 'Sign in on your phone to approve this computer login.';

  it('signed out, end to end: login says why, comes back to the code, the right number approves, the computer is signed in', () => {
    visit('/login');
    app((m) => {
      const code = newCode(m); // the computer's code
      cy.visit(`/qr#t=${code.token}`, signedOut);
      cy.location('pathname').should('eq', '/login');
      cy.location('hash').should('eq', ''); // the token never stays in the address bar
      cy.get('[data-testid=qr-approve-note]').should('have.text', approveNote);
      cy.contains('button', 'Sign in with a QR code').should('not.exist'); // no second code on the phone
      logIn();
      cy.location('pathname').should('eq', '/qr');
      cy.contains('h1', 'Sign in on another device?');
      cy.get('[role=group] button').should('have.length', 3)
        .then((buttons) => expect([...buttons].map((b) => b.textContent.trim())).to.include(String(code.matchCode)));
      cy.get('[role=group] button').each((b) => expect(b.text().trim()).to.match(/^\d{2}$/));
      cy.contains('[role=group] button', String(code.matchCode)).click();
      cy.contains('h1', 'Approved');
      cy.window().then((win) => expect(win.sessionStorage.getItem('syncspace.qr.token')).to.equal(null));
      // The computer collects its sign-in with its own secret, once, as the approver.
      cy.then(() => {
        const claim = m.server.handle({ method: 'POST', path: '/auth/qr/claim', userId: null, simulated: true, body: { secret: code.secret } });
        expect(claim.status).to.equal('signed-in');
        expect(claim.user.email).to.equal(EMAIL);
        expect(m.server.handle({ method: 'POST', path: '/auth/qr/claim', userId: null, simulated: true, body: { secret: code.secret } }).status).to.equal('expired');
      });
    });
  });

  it('signed out, and the login page was reloaded on the way (router state lost): still comes back to the code', () => {
    visit('/login');
    app((m) => {
      const code = newCode(m);
      cy.visit(`/qr#t=${code.token}`, signedOut);
      cy.location('pathname').should('eq', '/login');
      cy.contains('a', 'Forgot?').click();
      cy.location('pathname').should('eq', '/forgot');
      cy.visit('/login', signedOut); // a fresh page: no router state from /qr any more
      cy.get('[data-testid=qr-approve-note]').should('have.text', approveNote);
      logIn();
      cy.location('pathname').should('eq', '/qr');
      cy.contains('h1', 'Sign in on another device?');
    });
  });

  it('a code that expired while logging in says so, and how to get a fresh one', () => {
    visit('/login');
    app((m) => {
      const code = newCode(m);
      cy.visit(`/qr#t=${code.token}`, signedOut);
      cy.location('pathname').should('eq', '/login');
      cy.then(() => m.write((db) => { db.qrLogins.find((q) => q.token === code.token).expiresAt = Date.now() - 1; }));
      logIn();
      cy.location('pathname').should('eq', '/qr');
      cy.contains('h1', 'This code has expired');
      cy.contains('On the computer, get a fresh code, then scan it');
      cy.window().then((win) => expect(win.sessionStorage.getItem('syncspace.qr.token')).to.equal(null));
    });
  });

  it('an old code left in the tab does not take over a later, normal login', () => {
    cy.visit('/login', {
      onBeforeLoad(win) {
        win.localStorage.setItem('syncspace.mock.auto', 'off');
        win.localStorage.setItem('syncspace.mock.refresh', 'none');
        win.sessionStorage.setItem('syncspace.qr.token', JSON.stringify({ token: 'x'.repeat(43), at: Date.now() - 10 * 60 * 1000 }));
      },
    });
    cy.get('[data-testid=qr-approve-note]').should('not.exist');
    cy.contains('button', 'Sign in with a QR code').should('exist');
    logIn();
    cy.location('pathname', { timeout: 8000 }).should('not.be.oneOf', ['/login', '/qr']);
  });

  it('an expired or unknown code is refused clearly', () => {
    visit('/login', { signedIn: true });
    cy.visit('/qr#t=not-a-real-code-at-all-not-a-real-code-xx');
    cy.contains('h1', 'This code has expired');
    cy.contains('On the computer, get a fresh code');
  });
});
