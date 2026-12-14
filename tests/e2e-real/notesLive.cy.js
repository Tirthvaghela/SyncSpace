// Live notes in a real browser against the REAL backend (tests/e2e-real/run.mjs starts it):
// what is typed in the TipTap editor travels over /notes to the server, is stored, survives a
// reload, and changes made on the server reach the open editor live; access removed during a
// session closes the note. Nothing here is mocked.
import { call, logIn, mid, sessionOf, tokenOf } from './session.js';

const editor = () => cy.get('[role=textbox][aria-label=Note]', { timeout: 15000 });
const status = (value) => cy.get('[data-note-status]', { timeout: 15000 }).should('have.attr', 'data-note-status', value);

describe('Live notes against the real backend', () => {
  let board;
  before(() => {
    tokenOf('owner').then((token) => call(token, 'POST', '/boards', { name: 'Real board', template: 'sprint' })).then((res) => { board = res.body.data; });
  });

  it('typing is stored on the server, survives a reload, and server-side changes reach the editor live', () => {
    logIn('member');
    cy.visit('/notes');
    cy.contains('button', 'New note').click();
    cy.get('[role=dialog] input').first().type('Real retro');
    cy.contains('[role=dialog] button', 'Create note').click();
    cy.location('pathname').should('match', /^\/notes\/[a-f0-9]{24}$/);
    status('saved');
    editor().click().type('First line from the browser');
    status('saved');
    // The server folds after a 1 s pause: its excerpt then has the typed words.
    cy.wait(2500);
    // Found by title: the dialog puts it on the workspace's first board, which depends on the
    // specs that ran before this one.
    tokenOf('member').then((token) => call(token, 'GET', '/notes')).its('body.data.notes')
      .then((notes) => notes.find((n) => n.title === 'Real retro')).its('excerpt').should('eq', 'First line from the browser');
    cy.reload();
    editor().should('contain.text', 'First line from the browser');
    // Another person restores the first version (taken at the first save) while this editor is
    // open; the change arrives here through the socket, without a reload.
    editor().click().type('{moveToEnd}{enter}Second line');
    status('saved');
    cy.location('pathname').then((path) => {
      const noteId = path.split('/').pop();
      tokenOf('owner').then((token) => {
        call(token, 'GET', `/notes/${noteId}/history`).then((res) => {
          const first = res.body.data.snapshots.at(-1);
          call(token, 'POST', `/notes/${noteId}/history/${first.id}/restore`, { clientMutationId: mid() });
        });
      });
    });
    editor().should('not.contain.text', 'Second line').and('contain.text', 'First line from the browser');
  });

  it('a Viewer of a shared board reads live and is closed out when sharing ends', () => {
    let noteId;
    let viewerId;
    sessionOf('viewer').then((s) => { viewerId = s.userId; });
    tokenOf('member').then((token) => call(token, 'POST', '/notes', { boardId: board.id, title: 'Shared plan', clientMutationId: mid() }))
      .then((res) => { noteId = res.body.data.note.id; });
    tokenOf('owner').then((token) => call(token, 'PUT', `/boards/${board.id}/viewers/${viewerId}`, { clientMutationId: mid() }));
    logIn('viewer');
    cy.then(() => cy.visit(`/notes/${noteId}`));
    status('saved');
    cy.contains('You can read this note').should('be.visible');
    editor().should('have.attr', 'contenteditable', 'false');
    tokenOf('owner').then((token) => call(token, 'DELETE', `/boards/${board.id}/viewers/${viewerId}`, { clientMutationId: mid() }));
    cy.contains('You no longer have access to this note.', { timeout: 15000 }).should('be.visible');
  });
});
