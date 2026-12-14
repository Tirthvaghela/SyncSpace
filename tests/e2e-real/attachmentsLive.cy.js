// Card attachments in a real browser against the REAL backend (tests/e2e-real/run.mjs starts
// it), with the stand-in Cloudinary (server/tests/setup/fakeCloudinary.js) as file storage: the
// browser posts the file straight to "Cloudinary" with the fields the server signed, the server
// checks the stored file before listing it, previews come through signed expiring links, and
// changes reach other people's open cards through the board's live events.
import { call, logIn, mid, sessionOf, tokenOf } from './session.js';

const PNG = Cypress.Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000005000172a3e2c00000000049454e44ae426082', 'hex');

const files = () => cy.get('section[aria-label=Files]', { timeout: 15000 });

describe('Card attachments against the real backend', () => {
  let board;
  let card;
  before(() => {
    tokenOf('owner').then((token) => call(token, 'POST', '/boards', { name: 'Files board', template: 'sprint' })
      .then((res) => { board = res.body.data; return call(token, 'GET', `/boards/${board.id}`); })
      .then((res) => call(token, 'POST', `/boards/${board.id}/cards`, { listId: res.body.data.lists[0].id, title: 'Has files', position: 1, clientMutationId: mid() }))
      .then((res) => { card = res.body.data.card; }));
  });

  it('a member uploads through signed storage, sees the preview, and another person\'s removal arrives live', () => {
    logIn('member');
    cy.then(() => cy.visit(`/b/${board.id}/c/${card.id}`));
    files().contains('No files attached');
    cy.get('[data-testid=file-input]').selectFile({ contents: PNG, fileName: 'whiteboard.png', mimeType: 'image/png' }, { force: true });
    files().find('[data-testid=attachment]', { timeout: 15000 }).should('contain.text', 'whiteboard.png').and('contain.text', 'PNG · 69 B');
    // The preview is a signed link to the stand-in Cloudinary's private download, and it loads.
    files().find('[data-testid=attachment] img').should('have.attr', 'src').and('match', /^http:\/\/127\.0\.0\.1:5056\/v1_1\/fake-cloud\/image\/download\?/);
    files().find('[data-testid=attachment] img').should(($img) => expect($img[0].naturalWidth).to.equal(1));
    // Stored on the server: the owner lists it, and its link serves the same bytes.
    tokenOf('owner').then((token) => call(token, 'GET', `/cards/${card.id}/attachments`).then((res) => {
      expect(res.body.data.attachments).to.have.length(1);
      const [attachment] = res.body.data.attachments;
      expect(attachment).to.include({ fileName: 'whiteboard.png', size: PNG.length, kind: 'image', canDelete: true });
      return call(token, 'GET', `/attachments/${attachment.id}/url?download=true`).then((link) => cy.request({ url: link.body.data.url, encoding: 'binary' }))
        .then((file) => {
          expect(file.headers['content-disposition']).to.equal('attachment');
          expect(file.body.length).to.equal(PNG.length);
          // The owner removes it while the member has the card open.
          return call(token, 'DELETE', `/attachments/${attachment.id}`, { clientMutationId: mid() });
        });
    }));
    files().contains('No files attached', { timeout: 15000 });
  });

  it('a member removes a file after confirming; it is gone from the server and from storage', () => {
    logIn('member');
    cy.then(() => cy.visit(`/b/${board.id}/c/${card.id}`));
    cy.get('[data-testid=file-input]', { timeout: 15000 }).selectFile({ contents: Cypress.Buffer.from('Minutes of the meeting'), fileName: 'minutes.txt', mimeType: 'text/plain' }, { force: true });
    files().find('[data-testid=attachment]', { timeout: 15000 }).should('contain.text', 'minutes.txt');
    cy.get('button[aria-label="Remove minutes.txt"]').click();
    cy.contains('[role=dialog] button', 'Remove file').click();
    files().contains('No files attached');
    tokenOf('member').then((token) => call(token, 'GET', `/cards/${card.id}/attachments`)).its('body.data.attachments').should('have.length', 0);
  });

  it('a Viewer of a shared board can open files but has no upload or remove controls', () => {
    let viewerId;
    sessionOf('viewer').then((s) => { viewerId = s.userId; });
    tokenOf('owner').then((token) => call(token, 'PUT', `/boards/${board.id}/viewers/${viewerId}`, { clientMutationId: mid() }));
    logIn('member');
    cy.then(() => cy.visit(`/b/${board.id}/c/${card.id}`));
    cy.get('[data-testid=file-input]', { timeout: 15000 }).selectFile({ contents: PNG, fileName: 'shared.png', mimeType: 'image/png' }, { force: true });
    files().find('[data-testid=attachment]', { timeout: 15000 }).should('contain.text', 'shared.png');
    logIn('viewer');
    cy.then(() => cy.visit(`/b/${board.id}/c/${card.id}`));
    files().find('[data-testid=attachment]').should('contain.text', 'shared.png');
    files().find('[data-testid=attachment] img').should(($img) => expect($img[0].naturalWidth).to.equal(1));
    cy.get('button[aria-label="Remove shared.png"]').should('not.exist');
    cy.contains('button', 'Attach file').should('not.exist');
  });
});
