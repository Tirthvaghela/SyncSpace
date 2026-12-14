// The board's Timeline page (client/src/features/boards/TimelineView.jsx, laid out as the design
// reference by BoardPage.jsx and BoardViewsPill.jsx) and start dates in the
// card panel, against the MOCK backend. Mock mode pins today to 2026-12-01; the seed gives Sprint
// 4's cards the design reference's start dates and dependencies (src/mocks/seed.js).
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

const TIMELINE = '/b/sprint-4?view=timeline';
const DAY = 42; // pixels per day at Day zoom
function visit(path, { user = 'tv' } = {}) {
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
    const m = { db: await load('/src/mocks/db.js'), server: await load('/src/mocks/server.js') };
    m.read = () => m.db.readDb();
    m.write = (d) => m.db.writeDb(d);
    m.as = (userId, method, path, body = {}) => m.server.handle({ method, path, userId, simulated: true, body: { clientMutationId: `m_cy_${Math.random().toString(36).slice(2)}`, ...body } });
    return fn(m);
  });
}
const bar = (id) => cy.get(`[data-testid=timeline-bar][data-card-id="${id}"]`);
const row = (id) => cy.get(`[data-testid=timeline-row][data-card-id="${id}"]`);
const pane = () => cy.get('[data-testid=card-pane]');
const dbDates = (id, startDate, dueDate) => cy.window({ timeout: 10000 }).should((win) => {
  const card = JSON.parse(win.localStorage.getItem('syncspace.mock.db.v1')).cards.find((c) => c.id === id);
  expect({ startDate: card.startDate, dueDate: card.dueDate }).to.deep.equal({ startDate, dueDate });
});
const noOverflow = () => cy.document().then((doc) => {
  expect(doc.documentElement.scrollWidth, 'no horizontal page scroll').to.be.at.most(doc.documentElement.clientWidth);
});
const demote = (userId) => app((m) => {
  const db = m.read();
  db.memberships.find((x) => x.userId === userId).role = 'viewer';
  db.boards.find((b) => b.id === 'sprint-4').viewerIds = [userId];
  m.write(db);
});

// Real pointer events, as a mouse sends them: down on the bar (or an edge), moves, up.
function pull(selector, dx, { release = true } = {}) {
  cy.get(selector).should('be.visible').then(($el) => {
    const el = $el[0];
    const win = el.ownerDocument.defaultView;
    const r = el.getBoundingClientRect();
    const x0 = r.left + r.width / 2;
    const y0 = r.top + r.height / 2;
    const fire = (target, type, x) => target.dispatchEvent(new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, isPrimary: true, pointerType: 'mouse', clientX: x, clientY: y0 }));
    fire(el, 'pointerdown', x0);
    fire(el.ownerDocument, 'pointermove', x0 + Math.sign(dx) * 6);
    fire(el.ownerDocument, 'pointermove', x0 + dx);
    if (release) fire(el.ownerDocument, 'pointerup', x0 + dx);
  });
}
const barSel = (id) => `[data-testid=timeline-bar][data-card-id="${id}"]`;
const edge = (id, which) => `${barSel(id)} [data-edge=${which}]`;

describe('Board timeline (mock backend)', () => {
  beforeEach(() => cy.viewport(1440, 900));

  it('opens from the board view selector, in date order, with unscheduled cards last', () => {
    visit('/b/sprint-4');
    cy.contains('[role=tab]', 'Timeline').find('span').should('not.exist'); // no Preview badge
    cy.contains('[role=tab]', 'Timeline').click();
    cy.location('search').should('eq', '?view=timeline');
    // By start date (or the one date), then due date, as the design reference; no list headers.
    cy.get('[data-testid=timeline-row]').then(($rows) => {
      expect([...$rows].map((r) => r.dataset.cardId).slice(0, 14)).to.deep.equal(['TND-119', 'TND-121', 'TND-133', 'TND-142', 'TND-131', 'TND-150', 'TND-138', 'TND-127', 'TND-145', 'TND-152', 'TND-160', 'TND-147', 'TND-155', 'TND-161']);
    });
    cy.get('[data-testid=timeline-group]').then(($groups) => expect([...$groups].map((g) => g.textContent)).to.deep.equal(['Unscheduled2']));
    cy.get('[data-testid=timeline-group][data-unscheduled]').should('exist');
    row('TND-162').should('contain.text', 'No start or due date').find('[data-testid=timeline-bar]').should('not.exist');
    cy.get('[data-testid=timeline-today]').should('exist');
    cy.get('[data-testid=timeline] [data-day="2026-12-01"]').should('have.class', 'bg-solid');
    noOverflow();
  });

  it('draws bars from start to due date, markers for a due date alone, and styles them by list', () => {
    visit(TIMELINE);
    bar('TND-131').should('have.attr', 'data-kind', 'bar').and('have.attr', 'data-state', 'progress')
      .and('have.css', 'width', `${8 * DAY - 4}px`) // Nov 26 to Dec 3
      .and('have.attr', 'aria-label').and('match', /Nov 26, 2026 to Dec 3, 2026, in progress/);
    bar('TND-119').should('have.attr', 'data-state', 'done');
    bar('TND-152').should('have.attr', 'data-state', 'todo');
    bar('TND-161').should('have.attr', 'data-kind', 'marker'); // due Dec 12, no start
    row('TND-131').find('button').first().should('contain.text', 'Refresh-token rotation').find('[role=img]').should('exist');
  });

  it('shows how late an unfinished card is, and never marks done cards late', () => {
    visit(TIMELINE);
    row('TND-142').find('[data-testid=timeline-late]').should('have.text', '3D LATE'); // due Nov 28, in progress
    bar('TND-142').should('have.attr', 'aria-label').and('match', /3 days late/);
    row('TND-119').find('[data-testid=timeline-late]').should('not.exist'); // done, due Nov 26
  });

  it('connects dependent cards, and ignores dependencies on cards that are not there', () => {
    visit('/home');
    app((m) => { const db = m.read(); db.cards.find((c) => c.id === 'TND-155').dependencyIds.push('TND-999'); m.write(db); });
    visit(TIMELINE);
    cy.get('[data-testid=timeline-link]').should('have.length', 6);
    cy.get('[data-testid=timeline-link][data-from="TND-131"][data-to="TND-147"]').should('have.attr', 'd').and('match', /^M[\d.]+ [\d.]+ H/);
    cy.get('[data-testid=timeline-link][data-to="TND-155"]').should('have.length', 1).and('have.attr', 'data-from', 'TND-145');
  });

  it('zooms between day, week and month', () => {
    visit(TIMELINE);
    bar('TND-131').should('have.css', 'width', `${8 * DAY - 4}px`);
    cy.contains('[role=tab]', 'Week').click();
    bar('TND-131').should('have.css', 'width', `${8 * 16 - 4}px`);
    cy.get('[data-testid=timeline]').should('contain.text', 'Nov 30');
    cy.contains('[role=tab]', 'Month').click();
    bar('TND-131').should('have.css', 'width', `${8 * 5 - 4}px`);
    cy.get('[data-testid=timeline]').should('contain.text', 'DEC 2026');
    cy.contains('[role=tab]', 'Day').click();
    bar('TND-131').should('have.css', 'width', `${8 * DAY - 4}px`);
  });

  it('opens a card from its bar or its row, keeping the Timeline view', () => {
    visit(TIMELINE);
    bar('TND-147').click();
    cy.location('pathname').should('eq', '/b/sprint-4/c/TND-147');
    cy.location('search').should('eq', '?view=timeline');
    pane().should('have.attr', 'aria-label', 'Rate-limit the invite endpoint');
    row('TND-161').find('button').first().click();
    cy.location('pathname').should('eq', '/b/sprint-4/c/TND-161');
  });

  it('moves a bar: both dates shift by the days dragged', () => {
    visit(TIMELINE);
    pull(barSel('TND-147'), 2 * DAY);
    dbDates('TND-147', '2026-12-05', '2026-12-07');
    bar('TND-147').should('have.attr', 'aria-label').and('match', /Dec 5, 2026 to Dec 7, 2026/);
    cy.get('[data-testid="announcer"]').should('contain.text', 'TND-147 now DEC 5–DEC 7.');
  });

  it('resizes from either edge: the left edge changes the start, the right edge the due date', () => {
    visit(TIMELINE);
    pull(edge('TND-147', 'start'), -DAY);
    dbDates('TND-147', '2026-12-02', '2026-12-05');
    pull(edge('TND-147', 'end'), 2 * DAY);
    dbDates('TND-147', '2026-12-02', '2026-12-07');
    // An edge never passes the other one.
    pull(edge('TND-147', 'start'), 9 * DAY);
    dbDates('TND-147', '2026-12-07', '2026-12-07');
  });

  it('moves a single-date marker', () => {
    visit(TIMELINE);
    pull(barSel('TND-161'), DAY);
    dbDates('TND-161', null, '2026-12-13');
  });

  it('shows a dashed preview and the proposed dates while dragging; Escape cancels', () => {
    visit(TIMELINE);
    pull(barSel('TND-147'), 2 * DAY, { release: false });
    // As the reference: the bar stays on its dates and a dashed outline shows the new ones.
    cy.get('[data-testid=timeline-ghost]').should('have.class', 'border-dashed').and('have.css', 'width', `${3 * DAY - 4}px`);
    bar('TND-147').should('have.attr', 'aria-label').and('match', /Dec 3, 2026 to Dec 5, 2026/);
    cy.get('[data-testid=timeline-drag-label]').should('contain.text', 'TND-147 · DEC 3–DEC 5').and('contain.text', 'DEC 5–DEC 7');
    const escape = () => cy.document().then((doc) => doc.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { bubbles: true, key: 'Escape', code: 'Escape' })));
    escape();
    cy.get('[data-testid=timeline-drag-label]').should('not.exist');
    cy.get('[data-testid=timeline-ghost]').should('not.exist');
    pull(edge('TND-147', 'end'), 2 * DAY, { release: false });
    cy.get('[data-testid=timeline-drag-label]').should('have.text', 'DUE DEC 5 → DEC 7');
    escape();
    dbDates('TND-147', '2026-12-03', '2026-12-05');
  });

  it('lets a Viewer look and open cards, but not move or resize them', () => {
    visit('/home');
    demote('mp');
    visit(TIMELINE, { user: 'mp' });
    bar('TND-147').should('be.visible').find('[data-edge]').should('not.exist');
    cy.contains('Drag a bar to move it').should('not.exist');
    pull(barSel('TND-147'), 2 * DAY);
    cy.get('[data-testid=timeline-drag-label]').should('not.exist');
    dbDates('TND-147', '2026-12-03', '2026-12-05');
    bar('TND-147').click();
    pane().should('be.visible');
  });

  it('puts the bar back and shows the server\'s message when the change is refused', () => {
    visit(TIMELINE, { user: 'pa' });
    bar('TND-147').find('[data-edge]').should('exist');
    demote('pa'); // the server now refuses what her screen still allows
    pull(barSel('TND-147'), 2 * DAY);
    cy.contains('[role=status]', "You don't have permission to do that.").should('be.visible');
    bar('TND-147').should('have.attr', 'aria-label').and('match', /Dec 3, 2026 to Dec 5, 2026/);
    dbDates('TND-147', '2026-12-03', '2026-12-05');
  });

  it('follows another person changing the dates, without a reload', () => {
    visit(TIMELINE);
    app((m) => { m.as('mc', 'PATCH', '/cards/TND-155', { changes: { startDate: '2026-12-06' } }); });
    bar('TND-155').should('have.attr', 'aria-label').and('match', /Dec 6, 2026 to Dec 8, 2026/);
  });

  it('keeps the card column narrow on a phone, with the chart scrolling inside, not the page', () => {
    cy.viewport(375, 812);
    visit(TIMELINE);
    row('TND-131').find('button').first().should('contain.text', 'TND-131').and('not.contain.text', 'Refresh-token rotation')
      .and('have.attr', 'aria-label').and('match', /Refresh-token rotation/);
    cy.get('[data-testid=timeline-scroller]').should(($s) => expect($s[0].scrollWidth).to.be.greaterThan($s[0].clientWidth));
    noOverflow();
    // The board's view tabs are there on a phone too.
    cy.get('[role=tablist][aria-label="Board view"]').should('be.visible');
    // On a phone a card opens from its row; the bar may sit under the card column while scrolled.
    row('TND-131').find('button').first().click();
    pane().should('be.visible');
  });

  it('fits a tablet without horizontal page scrolling', () => {
    cy.viewport(768, 1024);
    visit(TIMELINE);
    bar('TND-131').should('exist');
    noOverflow();
  });

  it('has no rail entry of its own: the board\'s view tabs open it, and the rail keeps Boards active', () => {
    visit('/b/sprint-4');
    cy.contains('[data-list-id]', 'To do').should('be.visible');
    cy.get('nav[aria-label=Main] a[href="/timeline"]').should('not.exist');
    cy.contains('[role=tab]', 'Timeline').click();
    cy.location('search').should('eq', '?view=timeline');
    bar('TND-131').should('exist');
    cy.get('nav[aria-label=Main] a[href="/boards"]').should('have.attr', 'aria-current', 'page');
  });

  it('still opens the last board\'s Timeline from /timeline (a link, the command palette)', () => {
    visit('/b/sprint-4');
    cy.contains('[data-list-id]', 'To do').should('be.visible');
    cy.get('button[aria-label="Search, jump to, or run a command"]').click();
    cy.get('[role=dialog][aria-label="Command palette"] input').type('Timeline');
    cy.get('[role=option]').filter((_, el) => el.textContent.trim() === 'Timeline').first().click();
    cy.location('pathname').should('eq', '/b/sprint-4');
    cy.location('search').should('eq', '?view=timeline');
    bar('TND-131').should('exist');
  });

  it('keeps the reference\'s own heading, without the board header, but with the board\'s view tabs and filters', () => {
    visit(TIMELINE);
    cy.get('header .eyebrow').should('contain.text', 'Sprint 4').and('contain.text', 'Timeline');
    cy.get('h1').should('have.text', 'Timeline');
    cy.get('[data-testid=timeline]').should('exist');
    cy.contains(/\d+ of \d+ done/i).should('not.exist');
    cy.contains('button', 'Invite').should('not.exist');
    cy.get('[role=tablist][aria-label="Board view"]').should('be.visible');
    cy.contains('[role=tab]', 'Timeline').should('have.attr', 'aria-selected', 'true');
    cy.contains('button', 'Due this week').should('be.visible');
    // The panel is as tall as its rows, not the whole page (on a screen tall enough to hold them).
    cy.viewport(1440, 1500);
    cy.get('[data-testid=timeline-scroller]').should(($s) => {
      expect($s[0].scrollHeight - $s[0].clientHeight, 'no scrolling inside').to.be.at.most(1);
      expect($s[0].getBoundingClientRect().bottom, 'ends after its rows').to.be.lessThan(1500 - 200);
    });
    cy.viewport(1440, 900);
    // The breadcrumb's board name goes back to the board, with its header and filters.
    cy.get('header .eyebrow a').should('have.attr', 'href', '/b/sprint-4').click();
    cy.location('search').should('eq', '');
    cy.get('[role=tablist][aria-label="Board view"]').should('exist');
  });

  it('switches to the board\'s other views from the same tabs, with no separate pages pill', () => {
    visit(TIMELINE);
    cy.get('[data-testid=board-pages]').should('not.exist');
    cy.contains('[role=tab]', 'Calendar').click();
    cy.location('search').should('eq', '?view=calendar');
    cy.contains('[role=tab]', 'Timeline').click();
    cy.contains('[role=tab]', 'Board').click();
    cy.location('search').should('eq', '?view=board');
    cy.contains('[data-list-id]', 'To do').should('be.visible');
  });

  it('says when the board\'s filters hide cards, and clears them', () => {
    visit('/b/sprint-4');
    cy.contains('button', 'Due this week').click();
    cy.contains('[role=tab]', 'Timeline').click();
    cy.contains('button', /^Filtered · \d+ of 16 shown · Clear$/).click();
    cy.get('[data-testid=timeline-row]').should('have.length', 16);
    cy.contains('button', /^Filtered/).should('not.exist');
  });

  it('keeps the open card\'s panel beside the chart', () => {
    visit('/b/sprint-4/c/TND-131?view=timeline');
    pane().should('be.visible');
    cy.get('[data-testid=timeline]').should('be.visible');
    cy.get('[data-testid=board-pages]').should('not.exist');
  });
});

describe('Start dates in the card panel (mock backend)', () => {
  beforeEach(() => cy.viewport(1440, 900));

  it('sets, changes and clears a start date', () => {
    visit('/b/sprint-4/c/TND-161?view=timeline');
    pane().contains('button', 'Start').should('contain.text', 'No start date').click();
    cy.get('input[aria-label="Start date"]').should('have.attr', 'max', '2026-12-12').type('2026-12-09');
    dbDates('TND-161', '2026-12-09', '2026-12-12');
    pane().contains('button', 'Start').should('contain.text', 'Dec 9, 2026');
    bar('TND-161').should('have.attr', 'data-kind', 'bar');
    cy.contains('button', 'Clear start date').click(); // the editor is still open
    dbDates('TND-161', null, '2026-12-12');
    bar('TND-161').should('have.attr', 'data-kind', 'marker');
  });

  it('shows the server\'s refusal of a start date after the due date, and keeps the old one', () => {
    visit('/b/sprint-4/c/TND-147');
    pane().contains('button', 'Start').click();
    // Typed past the input's own limit: the server is what refuses it.
    cy.get('input[aria-label="Start date"]').type('2026-12-20');
    cy.contains('[role=status]', "The start date can't be after the due date.").should('be.visible');
    dbDates('TND-147', '2026-12-03', '2026-12-05');
    pane().contains('button', 'Start').should('contain.text', 'Dec 3, 2026');
  });

  it('refuses a due date before the start date', () => {
    visit('/b/sprint-4/c/TND-147');
    pane().contains('button', 'Due').click();
    cy.get('input[aria-label="Due date"]').should('have.attr', 'min', '2026-12-03').type('2026-12-01');
    cy.contains('[role=status]', "The due date can't be before the start date.").should('be.visible');
    dbDates('TND-147', '2026-12-03', '2026-12-05');
  });

  it('shows a Viewer both dates without letting them change either', () => {
    visit('/home');
    demote('mp');
    visit('/b/sprint-4/c/TND-147', { user: 'mp' });
    pane().should('contain.text', 'Start').and('contain.text', 'Dec 3, 2026').and('contain.text', 'Dec 5, 2026');
    pane().contains('button', 'Start').should('not.exist');
    pane().contains('button', 'Due').should('not.exist');
  });
});
