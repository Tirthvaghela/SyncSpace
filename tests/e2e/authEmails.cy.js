// Emails and their links after the H1 fix, against the MOCK backend, which follows the server
// (client/src/mocks/handlers/auth.js; server/src/services/auth/authService.js):
// - per IP (one browser): sign-up 10 an hour; forgot and resend 5 a quarter-hour; verify and reset
//   20 a quarter-hour;
// - per account: reset 3, verification 3, "already registered" notice 1, an hour; over it nothing is
//   sent and the answer is the same;
// - reset links work for 60 minutes, verification links 24 hours; up to 3 live per account and kind;
//   a successful reset or verification ends every link of its kind.
// The pages never claim an email was certainly sent, and never say whether an account exists.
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
    const m = { db: await load('/src/mocks/db.js'), server: await load('/src/mocks/server.js'), control: await load('/src/mocks/control.js') };
    m.read = () => m.db.readDb();
    // A request as the browser would send it, signed out: { ok, data } or { ok: false, status, message }.
    m.call = (method, path, body) => {
      try {
        return { ok: true, data: m.server.handle({ method, path, userId: null, simulated: true, body }) };
      } catch (error) {
        return { ok: false, status: error.status, message: error.message };
      }
    };
    m.links = (email, type) => {
      const db = m.read();
      const user = db.users.find((u) => u.email === email);
      return (db.authLinks ?? []).filter((l) => l.userId === user?.id && l.type === type);
    };
    return fn(m);
  });
}
const SEEDED = 'mimansa@team3.dev'; // a verified account in the mock seed
const PASSWORD = 'correct-horse-battery-9';

describe('what the pages say', () => {
  it('Forgot password: reset links work for 60 minutes; nothing says an email certainly went out', () => {
    visit('/forgot');
    cy.get('input[type=email]').type(SEEDED);
    cy.contains('button', /send/i).click();
    cy.contains('h1', 'Check your email');
    cy.contains(`If an account exists for ${SEEDED}, check its inbox for a reset link. Reset links work for 60 minutes.`);
    cy.contains('If no new one arrives, use the latest one you already have: earlier links keep working until they expire or the password is reset.');
    cy.contains('30 minutes').should('not.exist');
    cy.contains('a reset link is on its way').should('not.exist');
  });

  it('Verify: the resend note explains the latest email, without saying the account exists', () => {
    visit('/verify?email=someone%40team3.dev');
    cy.contains('Check someone@team3.dev for a verification link, and open it on this device to finish.');
    cy.contains('We sent a link').should('not.exist');
    cy.contains('button', 'Resend email').click();
    cy.contains('[role=status]', 'If that account still needs verifying, a new link is on its way. Emails can take a few minutes; if none arrives, use the latest one you received.');
  });

  it('an expired verification link says earlier links keep working, and a later mock link still knows its address', () => {
    visit('/verify?token=verify-nobody@team3.dev~2');
    choosePassword(PASSWORD);
    cy.contains('h1', 'Link expired');
    cy.contains('Verification links work for 24 hours. Send a new one; earlier links you received keep working until they expire or your email is verified.');
    cy.get('input[type=email]').should('not.exist'); // the address came from the link
  });

  it('existing and unknown accounts get the same page', () => {
    const page = (address) => {
      visit('/forgot');
      cy.get('input[type=email]').type(address);
      cy.contains('button', /send/i).click();
      cy.contains('h1', 'Check your email');
      return cy.get('main').invoke('text');
    };
    page(SEEDED).then((known) => {
      page('nobody@team3.dev').then((unknown) => {
        expect(unknown.replace('nobody@team3.dev', '<address>')).to.equal(known.replace(SEEDED, '<address>'));
      });
    });
  });

  it('no quota error per address: a fourth request in the hour looks exactly like the first', () => {
    visit('/forgot');
    app((m) => {
      for (let i = 0; i < 3; i += 1) expect(m.call('POST', '/auth/forgot', { email: SEEDED }).ok).to.equal(true);
      expect(m.links(SEEDED, 'reset')).to.have.length(3);
    });
    cy.get('input[type=email]').type(SEEDED);
    cy.contains('button', /send/i).click();
    cy.contains('h1', 'Check your email');
    cy.get('[role=alert]').should('not.exist');
    cy.contains(/too many|limit|quota/i).should('not.exist');
    app((m) => expect(m.links(SEEDED, 'reset')).to.have.length(3)); // the fourth was skipped silently
  });
});

describe('the mock backend matches the server', () => {
  it('answers alike for existing and unknown accounts, on all three routes', () => {
    visit('/login');
    app((m) => {
      const pairs = [
        ['/auth/forgot', { email: SEEDED }, { email: 'nobody@team3.dev' }],
        ['/auth/verify/resend', { email: SEEDED }, { email: 'nobody@team3.dev' }],
      ];
      for (const [path, known, unknown] of pairs) expect(m.call('POST', path, known)).to.deep.equal(m.call('POST', path, unknown));
      const taken = m.call('POST', '/auth/signup', { name: 'Someone', email: SEEDED, password: PASSWORD });
      const fresh = m.call('POST', '/auth/signup', { name: 'Someone', email: 'fresh@team3.dev', password: PASSWORD });
      expect(taken).to.deep.equal({ ok: true, data: { email: SEEDED } });
      expect(fresh).to.deep.equal({ ok: true, data: { email: 'fresh@team3.dev' } });
    });
  });

  it('reset links last 60 minutes; verification links 24 hours', () => {
    visit('/login');
    app((m) => {
      const started = Date.now();
      m.call('POST', '/auth/forgot', { email: SEEDED });
      m.call('POST', '/auth/signup', { name: 'New Person', email: 'new.person@team3.dev', password: PASSWORD });
      const [reset] = m.links(SEEDED, 'reset');
      const [verify] = m.links('new.person@team3.dev', 'verify');
      expect(reset.expiresAt - started).to.be.within(60 * 60_000 - 5_000, 60 * 60_000 + 5_000);
      expect(verify.expiresAt - started).to.be.within(24 * 3600_000 - 5_000, 24 * 3600_000 + 5_000);
    });
  });

  it('an earlier reset link still works after another email; a successful reset ends every reset link', () => {
    visit('/login');
    app((m) => {
      m.call('POST', '/auth/forgot', { email: SEEDED });
      m.call('POST', '/auth/forgot', { email: SEEDED });
      expect(m.links(SEEDED, 'reset').map((l) => l.token)).to.deep.equal([`reset-${SEEDED}`, `reset-${SEEDED}~2`]);
    });
    visit(`/reset/reset-${SEEDED}`); // the earlier email's link
    cy.get('input[type=password]').first().type('a-brand-new-password-1');
    cy.get('input[type=password]').last().type('a-brand-new-password-1');
    cy.contains('button', /password/i).click();
    cy.contains('h1', 'Password updated');
    app((m) => {
      expect(m.links(SEEDED, 'reset')).to.have.length(0);
      expect(m.call('POST', '/auth/reset', { token: `reset-${SEEDED}~2`, password: 'another-password-2' })).to.deep.equal({ ok: false, status: 410, message: 'This link has expired. Request a new one.' });
    });
  });

  it('at most three live links per account and kind: a fourth removes only the oldest', () => {
    visit('/login');
    app((m) => {
      for (let i = 0; i < 3; i += 1) m.call('POST', '/auth/forgot', { email: SEEDED });
      const db = m.read();
      db.accountEmails = {}; // a new hour
      m.db.writeDb(db);
      m.call('POST', '/auth/forgot', { email: SEEDED });
      expect(m.links(SEEDED, 'reset').map((l) => l.token)).to.deep.equal([`reset-${SEEDED}~2`, `reset-${SEEDED}~3`, `reset-${SEEDED}~4`]);
    });
  });

  it('an earlier verification link still works after a resend; verifying ends every verification link', () => {
    visit('/login');
    app((m) => {
      m.call('POST', '/auth/signup', { name: 'Ada Lovelace', email: 'ada.l@team3.dev', password: PASSWORD });
      m.call('POST', '/auth/verify/resend', { email: 'ada.l@team3.dev' });
      expect(m.links('ada.l@team3.dev', 'verify')).to.have.length(2);
    });
    visit('/verify?token=verify-ada.l@team3.dev'); // the first email's link
    choosePassword(PASSWORD);
    cy.contains('h1', 'Email verified');
    app((m) => {
      expect(m.links('ada.l@team3.dev', 'verify')).to.have.length(0);
      expect(m.call('POST', '/auth/verify', { token: 'verify-ada.l@team3.dev~2', password: PASSWORD })).to.deep.equal({ ok: false, status: 410, message: 'This link has expired.' });
    });
  });

  it('a failed verification email keeps the account; asking again later sends a link', () => {
    visit('/login');
    app((m) => {
      m.control.useMockControl.setState({ emailDelivery: 'fail' });
      expect(m.call('POST', '/auth/signup', { name: 'Grace Hopper', email: 'grace@team3.dev', password: PASSWORD })).to.deep.equal({ ok: true, data: { email: 'grace@team3.dev' } });
      const user = m.read().users.find((u) => u.email === 'grace@team3.dev');
      expect(user).to.include({ verified: false });
      expect(m.links('grace@team3.dev', 'verify')).to.have.length(0);
      m.control.useMockControl.setState({ emailDelivery: null });
      m.call('POST', '/auth/verify/resend', { email: 'grace@team3.dev' });
      expect(m.links('grace@team3.dev', 'verify')).to.have.length(1);
    });
  });

  it('per-account quotas: reset 3, verification 3, notice 1 an hour, skipped silently; unknown addresses count nothing', () => {
    visit('/login');
    app((m) => {
      for (let i = 0; i < 4; i += 1) m.call('POST', '/auth/forgot', { email: 'nobody@team3.dev' });
      expect(m.read().accountEmails ?? {}).to.deep.equal({});
      const db = m.read();
      db.ipLimits = {}; // a fresh IP allowance for this part
      m.db.writeDb(db);
      m.call('POST', '/auth/signup', { name: 'Linus T', email: 'linus@team3.dev', password: PASSWORD }); // verification 1
      for (let i = 0; i < 3; i += 1) m.call('POST', '/auth/verify/resend', { email: 'linus@team3.dev' }); // 2, 3, skipped
      for (let i = 0; i < 2; i += 1) m.call('POST', '/auth/signup', { name: 'Linus T', email: 'linus@team3.dev', password: PASSWORD }); // notice 1, skipped
      const id = m.read().users.find((u) => u.email === 'linus@team3.dev').id;
      expect(m.read().accountEmails[`verify:${id}`].count).to.equal(3);
      expect(m.read().accountEmails[`notice:${id}`].count).to.equal(1);
      expect(m.links('linus@team3.dev', 'verify')).to.have.length(3);
    });
  });

  it('the per-IP limits match the server: forgot and resend 5 a quarter-hour, sign-up 10 an hour', () => {
    visit('/login');
    app((m) => {
      const forgot = Array.from({ length: 6 }, (_, i) => m.call('POST', '/auth/forgot', { email: `p${i}@team3.dev` }));
      expect(forgot.map((r) => r.ok)).to.deep.equal([true, true, true, true, true, false]);
      expect(forgot[5]).to.deep.equal({ ok: false, status: 429, message: 'Too many requests. Please try again later.' });
      const signups = Array.from({ length: 11 }, (_, i) => m.call('POST', '/auth/signup', { name: 'Someone', email: `s${i}@team3.dev`, password: PASSWORD }));
      expect(signups.filter((r) => r.ok)).to.have.length(10);
      expect(signups[10]).to.include({ status: 429 });
    });
  });

  it('an invalid address is refused as the server refuses it', () => {
    visit('/login');
    app((m) => {
      expect(m.call('POST', '/auth/forgot', { email: 'not-an-address' })).to.deep.equal({ ok: false, status: 400, message: 'Use a full address, like name@company.com' });
      expect(m.call('POST', '/auth/verify/resend', {})).to.deep.equal({ ok: false, status: 400, message: 'Use a full address, like name@company.com' });
    });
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
