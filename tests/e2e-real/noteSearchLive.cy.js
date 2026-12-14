// Note search in a real browser against the REAL backend (tests/e2e-real/run.mjs starts it): words
// typed in the live editor are stored as the note's plain text and found through the command
// palette, which opens the note; a Viewer finds notes only on boards shared with them.
import { call, logIn, mid, sessionOf, tokenOf } from './session.js';

const palette = (text) => {
  cy.get('button[aria-label="Search, jump to, or run a command"]').click();
  cy.get('[role=dialog] input[role=combobox]').type(text);
};

describe('Note search against the real backend', () => {
  let shared;
  let hidden;
  before(() => {
    tokenOf('owner').then((token) => {
      call(token, 'POST', '/boards', { name: 'Search shared', template: 'sprint' }).then((res) => { shared = res.body.data; });
      call(token, 'POST', '/boards', { name: 'Search private', template: 'sprint' }).then((res) => { hidden = res.body.data; });
    });
  });

  it('words typed in a note are found from the palette, which opens the note', () => {
    let noteId;
    tokenOf('member').then((token) => call(token, 'POST', '/notes', { boardId: shared.id, title: 'Quarterly kickoff', clientMutationId: mid() }))
      .then((res) => { noteId = res.body.data.note.id; });
    logIn('member');
    cy.then(() => cy.visit(`/notes/${noteId}`));
    cy.get('[data-note-status]', { timeout: 15000 }).should('have.attr', 'data-note-status', 'saved');
    cy.get('[role=textbox][aria-label=Note]').click().type('Prepare the zeppelin migration checklist');
    cy.get('[data-note-status]').should('have.attr', 'data-note-status', 'saved');
    cy.wait(2500); // the server stores the plain text after a 1 s pause
    cy.visit('/home');
    palette('zeppelin');
    cy.contains('[role=presentation]', 'Notes', { timeout: 10000 }).should('exist');
    cy.contains('[role=option]', 'Quarterly kickoff').should('contain.text', 'Prepare the zeppelin migration checklist').and('contain.text', 'Search shared').click();
    cy.then(() => cy.location('pathname').should('eq', `/notes/${noteId}`));
    cy.get('[role=textbox][aria-label=Note]', { timeout: 15000 }).should('contain.text', 'zeppelin migration');
  });

  it('a Viewer finds notes only on boards shared with them', () => {
    let viewerId;
    sessionOf('viewer').then((s) => { viewerId = s.userId; });
    tokenOf('member').then((token) => {
      call(token, 'POST', '/notes', { boardId: shared.id, title: 'Lighthouse plan shared', clientMutationId: mid() });
      call(token, 'POST', '/notes', { boardId: hidden.id, title: 'Lighthouse plan private', clientMutationId: mid() });
    });
    tokenOf('owner').then((token) => call(token, 'PUT', `/boards/${shared.id}/viewers/${viewerId}`, { clientMutationId: mid() }));
    logIn('viewer');
    palette('lighthouse');
    cy.contains('[role=option]', 'Lighthouse plan shared', { timeout: 10000 });
    cy.contains('[role=option]', 'Lighthouse plan private').should('not.exist');
    tokenOf('viewer').then((token) => call(token, 'GET', '/search?q=lighthouse&type=notes')).its('body.data.notes.items')
      .then((items) => expect(items.map((n) => n.title)).to.deep.equal(['Lighthouse plan shared']));
  });
});
