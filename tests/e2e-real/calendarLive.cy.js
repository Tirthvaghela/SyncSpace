// The board's Calendar and Timeline views in a real browser against the REAL backend
// (tests/e2e-real/run.mjs starts it, with the throwaway scratch database): rescheduling on the
// Calendar, a start date from the card panel and a dragged Timeline bar are all stored through
// PATCH /api/cards/:id, which refuses impossible dates, also when two changes race. Viewer rules
// are covered by the server's tests and tests/e2e/calendar.cy.js and timeline.cy.js.
//
// One sign-in only: the API allows 20 per 15 minutes from this machine and the other specs use
// most of them (session.js). The API token comes from the browser's own session (POST
// /auth/refresh, which counts against the session limit instead).
import { API, call, logIn, mid } from './session.js';

// Calendar dates in the browser's own zone, as the app shows them ("2026-12-05").
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = new Date();
const due = iso(today);
// A neighbouring day in the same Monday-to-Sunday week, so both are always on screen.
const target = iso(new Date(today.getFullYear(), today.getMonth(), today.getDate() + (today.getDay() === 0 ? -1 : 1)));

function drag(id, toIso) {
  cy.get(`[data-testid=calendar-card][data-card-id="${id}"]`, { timeout: 15000 }).should('be.visible');
  cy.window().then(async (win) => {
    const { document: doc } = win;
    const from = doc.querySelector(`[data-testid=calendar-card][data-card-id="${id}"]`).getBoundingClientRect();
    const to = doc.querySelector(`[data-testid=calendar-day][data-day="${toIso}"]`).getBoundingClientRect();
    const start = [from.left + 20, from.top + 10];
    const end = [to.left + to.width / 2, to.top + to.height - 12];
    const fire = async (el, type, [clientX, clientY]) => {
      el.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY }));
      await new Promise((resolve) => { win.setTimeout(resolve, 60); });
    };
    await fire(doc.querySelector(`[data-testid=calendar-card][data-card-id="${id}"]`), 'mousedown', start);
    await fire(doc, 'mousemove', [start[0] + 12, start[1]]);
    await fire(doc, 'mousemove', end);
    await fire(doc, 'mousemove', [end[0] + 2, end[1]]);
    await fire(doc, 'mouseup', end);
  });
}

describe('Board calendar and timeline against the real backend', () => {
  it('a member reschedules on the Calendar, sets a start date, drags a Timeline bar; the API stores each and enforces the date rules', () => {
    cy.viewport(1440, 900);
    logIn('member');
    cy.request('POST', `${API}/api/auth/refresh`).its('body.data.accessToken').then((token) => {
      let board;
      let card;
      call(token, 'POST', '/boards', { name: 'Calendar board', template: 'sprint' })
        .then((res) => { board = res.body.data; return call(token, 'GET', `/boards/${board.id}`); })
        .then((res) => call(token, 'POST', `/boards/${board.id}/cards`, { listId: res.body.data.lists[0].id, title: 'Reschedule me', position: 1, clientMutationId: mid() }))
        .then((res) => { card = res.body.data.card; return call(token, 'PATCH', `/cards/${card.id}`, { changes: { dueDate: due }, clientMutationId: mid() }); })
        .then(() => {
          cy.visit(`/b/${board.id}?view=calendar`);
          cy.get(`[data-testid=calendar-day][data-day="${due}"] [data-card-id="${card.id}"]`, { timeout: 15000 }).should('exist');
          drag(card.id, target);
          cy.get(`[data-testid=calendar-day][data-day="${target}"] [data-card-id="${card.id}"]`).should('exist');
          // Stored by the server as exactly that calendar date (asked again until the save lands).
          const stored = (tries) => call(token, 'GET', `/boards/${board.id}`).then((res) => {
            const value = res.body.data.cards.find((c) => c.id === card.id).dueDate;
            if (value !== target && tries > 0) return cy.wait(250, { log: false }).then(() => stored(tries - 1));
            return value;
          });
          stored(20).should('eq', target);
          cy.reload();
          cy.get(`[data-testid=calendar-day][data-day="${target}"] [data-card-id="${card.id}"]`, { timeout: 15000 }).should('exist');

          // ---- Start dates and the Timeline, on the same card (one sign-in for the whole spec) ----
          const read = () => call(token, 'GET', `/boards/${board.id}`).its('body.data.cards').then((cards) => cards.find((c) => c.id === card.id));
          const patch = (changes) => cy.request({ method: 'PATCH', url: `${API}/api/cards/${card.id}`, failOnStatusCode: false, headers: { Authorization: `Bearer ${token}` }, body: { changes, clientMutationId: mid() } });
          const start = shift(target, -2);
          // The card panel saves a start date through the real API.
          cy.visit(`/b/${board.id}/c/${card.id}?view=timeline`);
          cy.get('[data-testid=card-pane]', { timeout: 15000 }).contains('button', 'Start').click();
          cy.get('input[aria-label="Start date"]').type(start);
          waitFor(read, (c) => c.startDate === start).should('include', { startDate: start, dueDate: target });
          // The server's date rules.
          patch({ startDate: shift(target, 1) }).its('body').should('deep.equal', { success: false, message: "The start date can't be after the due date." });
          patch({ dueDate: shift(start, -1) }).its('body').should('deep.equal', { success: false, message: "The due date can't be before the start date." });
          patch({ startDate: '2026-02-30' }).its('status').should('eq', 400);
          read().should('include', { startDate: start, dueDate: target });
          // Dragging the bar one day later moves both dates, and they are stored.
          cy.get('[data-testid=card-pane] button[aria-label=Close]').click();
          cy.get(`[data-testid=timeline-bar][data-card-id="${card.id}"]`, { timeout: 15000 }).should('have.attr', 'data-kind', 'bar').then(($bar) => {
            const el = $bar[0];
            const win = el.ownerDocument.defaultView;
            const r = el.getBoundingClientRect();
            const fire = (node, type, x) => node.dispatchEvent(new win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, isPrimary: true, pointerType: 'mouse', clientX: x, clientY: r.top + r.height / 2 }));
            const x0 = r.left + r.width / 2;
            fire(el, 'pointerdown', x0);
            fire(el.ownerDocument, 'pointermove', x0 + 6);
            fire(el.ownerDocument, 'pointermove', x0 + 42);
            fire(el.ownerDocument, 'pointerup', x0 + 42);
          });
          const moved = { startDate: shift(start, 1), dueDate: shift(target, 1) };
          waitFor(read, (c) => c.dueDate === moved.dueDate).should('include', moved);
          // Two changes at the same moment, each fine alone, that would cross: exactly one lands,
          // the card never has its start after its due date, and the Timeline shows what was stored.
          cy.window().then((win) => Promise.all([
            win.fetch(`${API}/api/cards/${card.id}`, { method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ changes: { startDate: moved.dueDate }, clientMutationId: mid() }) }),
            win.fetch(`${API}/api/cards/${card.id}`, { method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ changes: { dueDate: moved.startDate }, clientMutationId: mid() }) }),
          ]).then((answers) => answers.map((a) => a.status).sort())).should('deep.equal', [200, 400]);
          read().then((c) => {
            expect(c.startDate <= c.dueDate, 'start not after due').to.equal(true);
            // The open Timeline follows the stored dates through the board's live events.
            cy.get(`[data-testid=timeline-bar][data-card-id="${card.id}"]`, { timeout: 10000 }).should('have.attr', 'aria-label')
              .and('include', `${long(c.startDate)} to ${long(c.dueDate)}`);
          });
        });
    });
  });
});

// Asks again (up to 5 seconds) until `ok` holds for what `get` returns, then yields it.
function waitFor(get, ok, tries = 20) {
  return get().then((value) => (ok(value) || tries <= 0 ? value : cy.wait(250, { log: false }).then(() => waitFor(get, ok, tries - 1))));
}
// As the app's longDate: "Dec 6, 2026".
function long(day) {
  const [y, m, d] = day.split('-').map(Number);
  return `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]} ${d}, ${y}`;
}
function shift(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  return iso(new Date(y, m - 1, d + n));
}
