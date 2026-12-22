// The Redis row of Monitoring's Services panel (client/src/features/monitoring/MonitoringPage.jsx),
// from the server's own Redis state in GET /workspace/monitoring (service.redis:
// server/src/config/redis.js redisState). Against the MOCK backend, which reports Redis as not
// configured unless a test sets another state (useMockControl's `redis`). No Redis is involved.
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

function visit() {
  cy.visit('/monitoring', {
    onBeforeLoad(win) {
      win.localStorage.setItem('syncspace.mock.auto', 'off');
      win.localStorage.setItem('syncspace.mock.refresh', 'tv'); // the owner
    },
  });
}
// Sets what the (mock) server reports, then lets the page refresh as it does when it becomes
// visible again (the same load as its one-minute refresh).
function serverReports(redis) {
  cy.window().then(async (win) => {
    const loaded = win.performance.getEntriesByType('resource').map((e) => e.name).reverse();
    const url = loaded.find((name) => new URL(name).pathname === '/src/mocks/control.js') ?? '/src/mocks/control.js';
    (await new win.Function('url', 'return import(url)')(url)).useMockControl.setState({ redis });
  });
  cy.document().then((doc) => doc.dispatchEvent(new Event('visibilitychange')));
}
const row = () => cy.get('[data-testid=service-redis]', { timeout: 15000 });
const shows = (status, detail) => {
  row().should('contain.text', 'Redis').and('contain.text', status).and('contain.text', detail);
};

describe('Monitoring: the Redis row shows the server\'s real state', () => {
  it('1. not configured (no REDIS_URL): said as such, and no longer "Planned" or "Not set up"', () => {
    visit();
    shows('Not configured', 'No REDIS_URL · one instance');
    row().should('not.contain.text', 'Planned').and('not.contain.text', 'Not set up');
  });

  it('2–6. connecting, connected, reconnecting with a DNS failure, disconnected: each as the server reports it, as it changes', () => {
    visit();
    shows('Not configured', 'No REDIS_URL');
    serverReports({ configured: true, status: 'connecting', error: null });
    shows('Connecting', 'Configured');
    serverReports({ configured: true, status: 'reconnecting', error: 'ENOTFOUND' });
    shows('Reconnecting', 'DNS lookup failed (ENOTFOUND)');
    row().should('not.contain.text', 'Connected');
    serverReports({ configured: true, status: 'connected', error: null });
    shows('Connected', 'Configured');
    serverReports({ configured: true, status: 'disconnected', error: 'ECONNREFUSED' });
    shows('Disconnected', 'Connection refused (ECONNREFUSED)');
    serverReports({ configured: true, status: 'disconnected', error: 'ETIMEDOUT' });
    shows('Disconnected', 'Timed out (ETIMEDOUT)');
    serverReports({ configured: true, status: 'reconnecting', error: null });
    shows('Reconnecting', 'Configured · unavailable');
  });

  it('an unknown code is shown as a connection error with its code; an unknown status as Unknown', () => {
    visit();
    serverReports({ configured: true, status: 'disconnected', error: 'EPIPE' });
    shows('Disconnected', 'Connection error (EPIPE)');
    serverReports({ configured: true, status: 'something-new', error: null });
    shows('Unknown', 'Redis');
  });

  it('keeps the panel as it was: the same rows, in the same order', () => {
    visit();
    row().parent().find('> div').then((rows) => {
      expect([...rows].map((r) => r.querySelector('span.font-bold')?.textContent)).to.deep.equal(['API', 'MongoDB', 'Redis', 'Sockets']);
    });
  });
});
