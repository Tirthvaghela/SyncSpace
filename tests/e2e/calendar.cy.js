// The board's Calendar view (client/src/features/boards/CalendarView.jsx) against the MOCK
// backend. Mock mode pins today to 2026-12-01 (src/lib/dates.js), so the seed's cards fall in
// December 2026. Rescheduling goes through the board store's PATCH /cards/:id, as everywhere else.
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

const CALENDAR = '/b/sprint-4?view=calendar';
function visit(path, { user = 'tv', before } = {}) {
  cy.visit(path, {
    onBeforeLoad(win) {
      win.localStorage.setItem('syncspace.mock.auto', 'off');
      win.localStorage.setItem('syncspace.mock.refresh', user);
      before?.(win);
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
    m.set = (knobs) => m.control.useMockControl.setState(knobs);
    m.as = (userId, method, path, body = {}) => m.server.handle({ method, path, userId, simulated: true, body: { clientMutationId: `m_cy_${Math.random().toString(36).slice(2)}`, ...body } });
    return fn(m);
  });
}
const day = (iso) => cy.get(`[data-testid=calendar-day][data-day="${iso}"]`);
const chip = (id) => cy.get(`[data-testid=calendar-card][data-card-id="${id}"]`);
const heading = () => cy.get('[data-testid=calendar] h2');
const dbDue = (id, due) => cy.window({ timeout: 10000 }).should((win) => {
  const db = JSON.parse(win.localStorage.getItem('syncspace.mock.db.v1'));
  expect(db.cards.find((c) => c.id === id).dueDate).to.equal(due);
});
const noOverflow = () => cy.document().then((doc) => {
  expect(doc.documentElement.scrollWidth, 'no horizontal page scroll').to.be.at.most(doc.documentElement.clientWidth);
});
const asViewer = () => app((m) => {
  const db = m.read();
  db.memberships.find((x) => x.userId === 'mp').role = 'viewer';
  db.boards.find((b) => b.id === 'sprint-4').viewerIds = ['mp'];
  m.write(db);
});

// cy.trigger() builds plain events that dnd-kit's sensors ignore, so send real event types.
function drag(id, toIso) {
  chip(id).should('be.visible');
  cy.window().then(async (win) => {
    const { document: doc } = win;
    const from = doc.querySelector(`[data-testid=calendar-card][data-card-id="${id}"]`).getBoundingClientRect();
    const to = doc.querySelector(`[data-testid=calendar-day][data-day="${toIso}"]`).getBoundingClientRect();
    const start = [from.left + 20, from.top + 10];
    const end = [to.left + to.width / 2, to.top + to.height - 12];
    const fire = async (target, type, [clientX, clientY]) => {
      target.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY }));
      await new Promise((resolve) => { win.setTimeout(resolve, 60); });
    };
    await fire(doc.querySelector(`[data-testid=calendar-card][data-card-id="${id}"]`), 'mousedown', start);
    await fire(doc, 'mousemove', [start[0] + 12, start[1]]);
    await fire(doc, 'mousemove', end);
    await fire(doc, 'mousemove', [end[0] + 2, end[1]]);
    await fire(doc, 'mouseup', end);
  });
}
function press(...codes) {
  codes.forEach((code) => cy.focused().then(async ($el) => {
    const win = $el[0].ownerDocument.defaultView;
    $el[0].dispatchEvent(new win.KeyboardEvent('keydown', { bubbles: true, cancelable: true, code, key: code === 'Space' ? ' ' : code }));
    await new Promise((resolve) => { win.setTimeout(resolve, 80); });
  }));
}

describe('Board calendar (mock backend)', () => {
  beforeEach(() => cy.viewport(1440, 900));

  it('opens from the board view selector, with the month, weekday columns, muted neighbours and today marked', () => {
    visit('/b/sprint-4');
    cy.contains('[role=tab]', 'Calendar').click();
    cy.location('search').should('eq', '?view=calendar');
    heading().should('have.text', 'December 2026');
    cy.get('[data-testid=calendar-month]').contains('MON').should('be.visible');
    cy.get('[data-testid=calendar-day]').should('have.length', 35); // Nov 30 to Jan 3
    day('2026-11-30').find('span').first().should('have.class', 'text-muted');
    day('2026-12-01').find('[aria-current=date]').should('have.text', '1');
    cy.contains('[role=tab]', 'Calendar').find('span').should('not.exist'); // no Preview badge
    noOverflow();
  });

  it('moves between months, and Today returns to the current one', () => {
    visit(CALENDAR);
    cy.contains('button', 'Today').should('be.disabled');
    cy.get('button[aria-label="Next month"]').click();
    heading().should('have.text', 'January 2027');
    day('2027-01-01').should('exist');
    cy.get('button[aria-label="Previous month"]').click().click();
    heading().should('have.text', 'November 2026');
    chip('TND-133').should('be.visible'); // due Nov 25
    cy.contains('button', 'Today').should('be.enabled').click();
    heading().should('have.text', 'December 2026');
    day('2026-12-01').find('[aria-current=date]').should('exist');
  });

  it('shows one week at a time in Week view, with every card of the day', () => {
    visit(CALENDAR);
    cy.contains('[role=tab]', 'Week').click();
    cy.get('[data-testid=calendar-week] [data-testid=calendar-day]').should('have.length', 7);
    cy.get('[data-testid=calendar]').should('contain.text', 'NOV 30 – DEC 6');
    day('2026-12-04').find('[data-testid=calendar-card]').should('have.length', 3);
    cy.get('button[aria-label="Next week"]').click();
    cy.get('[data-testid=calendar]').should('contain.text', 'DEC 7 – DEC 13');
    chip('TND-155').should('be.visible'); // due Dec 8
    cy.contains('button', 'Today').click();
    cy.get('[data-testid=calendar]').should('contain.text', 'NOV 30 – DEC 6');
  });

  it('places cards on their due dates, with priority and assignee', () => {
    visit(CALENDAR);
    day('2026-12-02').within(() => { chip('TND-138').should('contain.text', 'Keyboard drag'); chip('TND-150').should('exist'); });
    day('2026-12-05').within(() => chip('TND-147').should('exist'));
    day('2026-12-12').within(() => chip('TND-161').should('exist'));
    // Urgent first, with its colours and an assignee avatar; the label says the priority.
    day('2026-12-02').find('[data-testid=calendar-card]').first().should('have.attr', 'data-card-id', 'TND-138')
      .and('have.attr', 'aria-label').and('match', /Urgent priority, due Dec 2, 2026/);
    chip('TND-138').find('[role=img]').should('have.attr', 'aria-label');
    chip('TND-138').should('have.css', 'background-color', 'rgb(255, 228, 230)');
    // Overdue and not done: said in the label.
    chip('TND-142').should('not.exist'); // Nov 28 is in November
    cy.get('button[aria-label="Previous month"]').click();
    chip('TND-142').should('have.attr', 'aria-label').and('match', /overdue, was due Nov 28, 2026/);
  });

  it('opens a card in the existing card panel, keeping the Calendar view', () => {
    visit(CALENDAR);
    chip('TND-147').click();
    cy.location('pathname').should('eq', '/b/sprint-4/c/TND-147');
    cy.location('search').should('eq', '?view=calendar');
    cy.get('[data-testid=card-pane]').should('have.attr', 'aria-label', 'Rate-limit the invite endpoint');
    cy.get('[data-testid=card-pane] button[aria-label=Close]').click();
    cy.location('pathname').should('eq', '/b/sprint-4');
    heading().should('have.text', 'December 2026');
  });

  it('reschedules a card by dragging it to another day, through PATCH /cards/:id', () => {
    visit(CALENDAR);
    drag('TND-147', '2026-12-09');
    day('2026-12-09').within(() => chip('TND-147').should('exist'));
    day('2026-12-05').find('[data-card-id="TND-147"]').should('not.exist');
    dbDue('TND-147', '2026-12-09');
    cy.get('[data-testid="announcer"]').should('contain.text', 'TND-147 now due Dec 9, 2026.');
    // Still there after a reload: stored, not just drawn.
    cy.reload();
    day('2026-12-09').within(() => chip('TND-147').should('exist'));
  });

  it('shows the drop target and the old and new dates while dragging', () => {
    visit(CALENDAR);
    chip('TND-147').should('be.visible');
    cy.window().then(async (win) => {
      const { document: doc } = win;
      const from = doc.querySelector('[data-card-id="TND-147"]').getBoundingClientRect();
      const to = doc.querySelector('[data-day="2026-12-09"]').getBoundingClientRect();
      const fire = (target, type, x, y) => target.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }));
      fire(doc.querySelector('[data-card-id="TND-147"]'), 'mousedown', from.left + 20, from.top + 10);
      fire(doc, 'mousemove', from.left + 32, from.top + 10);
      await new Promise((r) => { win.setTimeout(r, 60); });
      fire(doc, 'mousemove', to.left + to.width / 2, to.top + to.height - 12);
    });
    day('2026-12-09').should('have.class', 'bg-primary-tint').find('[data-testid=calendar-drop-preview]').should('exist');
    cy.get('[data-testid=calendar-drag-label]').should('contain.text', 'DUE DEC 5').and('contain.text', 'DEC 9');
    // Escape cancels the drag: nothing is saved.
    cy.document().then((doc) => doc.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { bubbles: true, key: 'Escape', code: 'Escape' })));
    cy.get('[data-testid=calendar-drag-label]').should('not.exist');
    dbDue('TND-147', '2026-12-05');
  });

  it('reschedules with the keyboard: Space, arrow keys, Space', () => {
    visit(CALENDAR);
    chip('TND-147').focus();
    press('Space', 'ArrowRight', 'ArrowDown', 'Space');
    dbDue('TND-147', '2026-12-13');
    day('2026-12-13').within(() => chip('TND-147').should('exist'));
  });

  it('puts the card back on its day when the server refuses the change', () => {
    // Priyanka opens the Calendar as a member; the server then makes her a Viewer, so the
    // change her screen still allows is refused (403), as a real server would.
    visit(CALENDAR, { user: 'pa' });
    chip('TND-147').should('be.visible').and('have.attr', 'aria-roledescription');
    app((m) => {
      const db = m.read();
      db.memberships.find((x) => x.userId === 'pa').role = 'viewer';
      db.boards.find((b) => b.id === 'sprint-4').viewerIds = ['pa'];
      m.write(db);
    });
    drag('TND-147', '2026-12-09');
    cy.contains('[role=status]', "You don't have permission to do that.").should('be.visible');
    day('2026-12-05').within(() => chip('TND-147').should('exist'));
    day('2026-12-09').find('[data-card-id="TND-147"]').should('not.exist');
    dbDue('TND-147', '2026-12-05');
  });

  it('lets a Viewer look and open cards, but not drag or reschedule', () => {
    visit('/home');
    asViewer();
    visit(CALENDAR, { user: 'mp' });
    chip('TND-147').should('be.visible').and('not.have.attr', 'aria-roledescription');
    drag('TND-147', '2026-12-09');
    day('2026-12-05').within(() => chip('TND-147').should('exist'));
    cy.get('[data-testid=calendar-drag-label]').should('not.exist');
    dbDue('TND-147', '2026-12-05');
    chip('TND-147').click();
    cy.get('[data-testid=card-pane]').should('be.visible');
    // The mock server refuses a Viewer's change as the real one does.
    app((m) => {
      expect(() => m.as('mp', 'PATCH', '/cards/TND-147', { changes: { dueDate: '2026-12-09' } })).to.throw();
    });
  });

  it('lists cards without a due date in a section that opens and closes', () => {
    visit(CALENDAR);
    app((m) => {
      const undated = m.read().cards.filter((c) => c.boardId === 'sprint-4' && !c.dueDate).length;
      expect(undated).to.be.greaterThan(0);
      cy.contains('button', `No due date (${undated})`).as('toggle');
    });
    cy.get('@toggle').should('have.attr', 'aria-expanded', 'false');
    chip('TND-162').should('not.exist');
    cy.get('@toggle').click().should('have.attr', 'aria-expanded', 'true');
    chip('TND-162').should('be.visible').click();
    cy.location('pathname').should('eq', '/b/sprint-4/c/TND-162');
    cy.get('@toggle').click().should('have.attr', 'aria-expanded', 'false');
    chip('TND-162').should('not.exist');
  });

  it('shows three cards in a day and the rest behind "+N more"', () => {
    visit('/home');
    app((m) => { const db = m.read(); db.cards.find((c) => c.id === 'TND-147').dueDate = '2026-12-04'; m.write(db); });
    visit(CALENDAR);
    day('2026-12-04').find('[data-testid=calendar-card]').should('have.length', 3);
    day('2026-12-04').contains('button', '+1 more').click();
    cy.get('[role=dialog][aria-label="Cards due Dec 4, 2026"]').within(() => {
      cy.get('[data-testid=calendar-card]').should('have.length', 4);
      cy.get('[data-card-id="TND-147"]').click();
    });
    cy.location('pathname').should('eq', '/b/sprint-4/c/TND-147');
  });

  it('follows another person changing a due date, without a reload', () => {
    visit(CALENDAR);
    day('2026-12-08').within(() => chip('TND-155').should('exist'));
    app((m) => { m.as('mc', 'PATCH', '/cards/TND-155', { changes: { dueDate: '2026-12-10' } }); });
    day('2026-12-10').within(() => chip('TND-155').should('exist'));
    day('2026-12-08').find('[data-card-id="TND-155"]').should('not.exist');
  });

  it('becomes an agenda grouped by day on a phone, without horizontal scrolling', () => {
    cy.viewport(375, 812);
    visit(CALENDAR);
    heading().should('have.text', 'December 2026');
    cy.get('[data-testid=calendar-month]').should('not.exist');
    cy.get('[data-testid=calendar-agenda-day][data-day="2026-12-02"]').should('contain.text', 'WED, DEC 2').within(() => chip('TND-138').should('be.visible'));
    // Only days with cards, in date order.
    cy.get('[data-testid=calendar-agenda-day]').then(($days) => {
      const isos = [...$days].map((el) => el.dataset.day);
      expect(isos).to.deep.equal([...isos].sort());
      expect(isos.every((iso) => iso.startsWith('2026-12'))).to.equal(true);
    });
    noOverflow();
    chip('TND-147').click();
    cy.get('[data-testid=card-pane]').should('be.visible');
  });

  it('keeps the month grid without horizontal scrolling at tablet width', () => {
    cy.viewport(768, 1024);
    visit(CALENDAR);
    cy.get('[data-testid=calendar-month] [data-testid=calendar-day]').should('have.length', 35);
    chip('TND-147').should('be.visible');
    noOverflow();
  });

  describe('in other time zones', () => {
    const zone = (timezoneId) => cy.wrap(Cypress.automation('remote:debugger:protocol', { command: 'Emulation.setTimezoneOverride', params: { timezoneId } }));
    afterEach(() => zone('')); // back to the machine's own zone for every other test

    ['Pacific/Honolulu', 'Pacific/Kiritimati'].forEach((timezoneId) => {
      it(`keeps every card on its due date in ${timezoneId}`, () => {
        zone(timezoneId);
        visit(CALENDAR);
        cy.window().its('Intl').invoke('DateTimeFormat').invoke('resolvedOptions').its('timeZone').should('eq', timezoneId);
        day('2026-12-05').within(() => chip('TND-147').should('exist'));
        day('2026-12-02').within(() => chip('TND-138').should('exist'));
        day('2026-12-01').find('[aria-current=date]').should('exist');
        drag('TND-147', '2026-12-09');
        dbDue('TND-147', '2026-12-09'); // stored as the same calendar date
      });
    });
  });

  it('has no rail entry of its own, and /calendar still opens the last board\'s Calendar', () => {
    visit('/b/sprint-4');
    cy.contains('[data-list-id]', 'To do').should('be.visible');
    cy.get('nav[aria-label=Main] a[href="/calendar"]').should('not.exist');
    visit('/calendar');
    cy.location('pathname').should('eq', '/b/sprint-4');
    cy.location('search').should('eq', '?view=calendar');
    heading().should('have.text', 'December 2026');
  });
});
