// The core flow, against the mock backend with simulated teammates switched off.
const PASSWORD = 'syncspace-demo'; // shared demo password from src/mocks/seed.js
let problems;

function visit(path, { role, signedOut } = {}) {
  cy.visit(path, {
    onBeforeLoad(win) {
      win.localStorage.setItem('syncspace.mock.auto', 'off');
      if (signedOut) win.localStorage.setItem('syncspace.mock.refresh', 'none');
      if (role) win.sessionStorage.setItem('syncspace.mock.role', role);
    },
  });
}
const board = (options) => { visit('/b/sprint-4', options); cy.contains('[data-list-id]', 'To do').should('be.visible'); };
const card = (id) => cy.get(`[data-card-id="${id}"]`);
const list = (id) => cy.get(`[data-list-id="${id}"]`);
const saved = (id) => card(id).contains('Saving').should('not.exist');
const said = (text) => cy.get('[data-testid="announcer"]').should('contain.text', text);
const dev = (name) => cy.get('aside[aria-label="Developer panel"]').contains('button', name).click();
const openDev = () => cy.contains('button', 'DEV ONLY').click();

// cy.trigger() builds plain events that dnd-kit's sensors ignore, so send real event types.
function drag(id, listId) {
  card(id).should('be.visible');
  cy.window().then(async (win) => {
    const { document: doc } = win;
    const from = doc.querySelector(`[data-card-id="${id}"]`).getBoundingClientRect();
    const to = doc.querySelector(`[data-list-id="${listId}"]`).getBoundingClientRect();
    const start = [from.left + 20, from.top + 20];
    const end = [to.left + to.width / 2, to.top + 70];
    const fire = async (target, type, [clientX, clientY]) => {
      target.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY }));
      await new Promise((resolve) => { win.setTimeout(resolve, 60); });
    };
    await fire(doc.querySelector(`[data-card-id="${id}"]`), 'mousedown', start);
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
    await new Promise((resolve) => { win.setTimeout(resolve, 100); });
  }));
}

// Every page load in a test is watched, including reloads.
beforeEach(() => {
  problems = [];
  cy.on('window:before:load', (win) => {
    ['error', 'warn'].forEach((level) => {
      const original = win.console[level];
      win.console[level] = (...args) => { problems.push(args.join(' ')); original.apply(win.console, args); };
    });
  });
});
afterEach(() => { expect(problems, 'console errors and warnings').to.deep.equal([]); });

describe('Login', () => {
  it('shows an error for a wrong password, then logs in and goes to Home', () => {
    visit('/login', { signedOut: true });
    cy.contains('button', /^Log in$/).should('be.disabled');
    cy.get('input[type=email]').type('mimansa@team3.dev');
    cy.get('input[type=password]').type('wrong');
    cy.contains('button', /^Log in$/).click();
    cy.contains('[role=alert]', "Email and password don't match.");
    cy.get('input[type=password]').clear().type(PASSWORD);
    cy.contains('button', /^Log in$/).click();
    cy.location('pathname').should('eq', '/home');
    cy.contains('h1', 'Mimansa');
  });

  it('limits repeated attempts', () => {
    visit('/login', { signedOut: true });
    cy.get('input[type=email]').type('mimansa@team3.dev');
    cy.get('input[type=password]').type('wrong');
    for (let i = 0; i < 6; i += 1) cy.contains('button', /^Log in$/).should('be.enabled').click();
    cy.contains('[role=alert]', 'Too many attempts');
    cy.contains('button', /^Log in$/).should('be.disabled');
  });

  it('returns to the requested page and can log out', () => {
    visit('/inbox', { signedOut: true });
    cy.location('pathname').should('eq', '/login');
    cy.get('input[type=email]').type('mimansa@team3.dev');
    cy.get('input[type=password]').type(PASSWORD);
    cy.contains('button', /^Log in$/).click();
    cy.location('pathname').should('eq', '/inbox');
    cy.get('[aria-label^="Account"]').click();
    cy.contains('button', 'Log out').click();
    cy.location('pathname').should('eq', '/login');
  });

  it('answers a taken email exactly like a new one, as the server does', () => {
    visit('/signup', { signedOut: true });
    cy.get('input').eq(0).type('Someone Else');
    cy.get('input').eq(1).type('mimansa@team3.dev');
    cy.get('input').eq(2).type('long-enough-1');
    cy.contains('button', 'Create account').click();
    cy.location('pathname').should('eq', '/verify');
    cy.contains('Check mimansa@team3.dev for a verification link');
    cy.contains('[role=alert]', 'already exists').should('not.exist');
  });

  it('takes a new person from sign-up to their first board', () => {
    visit('/signup', { signedOut: true });
    cy.get('input').eq(0).type('New Person');
    cy.get('input').eq(1).type('new.person@weintern.example');
    cy.get('input').eq(2).type('long-enough-1');
    cy.contains('button', 'Create account').click();
    cy.contains('Check new.person@weintern.example for a verification link');
    visit('/verify?token=verify-new.person@weintern.example');
    choosePassword('long-enough-1');
    cy.contains('button', 'Continue').click();
    cy.location('pathname').should('eq', '/onboarding');
    cy.contains('label', 'Workspace name').parent().next('input').type('Night Shift');
    cy.contains('label', 'Workspace URL').parent().next('input').should('have.value', 'night-shift');
    cy.contains('button', 'Create workspace').click();
    cy.get('input[aria-label="Email 1"]').type('not-an-email');
    cy.contains('button', 'Send 1 invite').click();
    cy.contains('Check this email address');
    cy.contains('button', 'Skip for now').click();
    cy.contains('label', 'Board name').parent().next('input').type('First board');
    cy.contains('button', 'Create board and open it').click();
    cy.location('pathname').should('match', /^\/b\//);
    cy.contains('button', 'Invite');
  });
});

describe('Boards', () => {
  it('creates a board from a template', () => {
    visit('/boards');
    cy.contains('button', 'New board').click();
    cy.get('[role=dialog] input').first().type('Bug board');
    cy.contains('[role=dialog] label', 'Bug triage').click();
    cy.contains('button', 'Create board').click();
    ['New', 'Confirmed', 'Fixing', 'Verified'].forEach((name) => cy.contains('[data-list-id] h2', name));
  });

  it('moves a card with the mouse, survives a reload, and undoes', () => {
    board();
    drag('TND-152', 'review');
    list('review').find('[data-card-id="TND-152"]');
    cy.contains('[role=status]', 'Moved TND-152 to Review');
    cy.reload();
    list('review').find('[data-card-id="TND-152"]');
    drag('TND-152', 'done');
    cy.contains('[role=status]', 'Moved TND-152 to Done').contains('button', 'Undo').click();
    list('review').find('[data-card-id="TND-152"]');
  });

  it('moves a card with the keyboard and announces each step', () => {
    board();
    card('TND-152').focus();
    press('Space');
    said('Picked up TND-152');
    press('ArrowRight');
    said('Moved to In progress, position 5 of 5.');
    press('ArrowUp');
    said('Position 4 of 5 in In progress.');
    press('Space');
    list('doing').find('[data-card-id]').eq(3).should('have.attr', 'data-card-id', 'TND-152');
    cy.focused().should('have.attr', 'data-card-id', 'TND-152');
  });

  it('puts the card back when a keyboard move is cancelled', () => {
    board();
    card('TND-152').focus();
    press('Space', 'ArrowRight', 'Escape');
    said('Move cancelled. TND-152 returned to To do.');
    list('todo').find('[data-card-id="TND-152"]');
  });

  it('rolls back a rejected move and offers Retry', () => {
    board();
    openDev();
    dev('Reject next move');
    drag('TND-147', 'review');
    cy.contains('[role=status]', "so it's back in To do");
    list('todo').find('[data-card-id="TND-147"]');
    cy.contains('[role=status]', 'back in To do').contains('button', 'Retry').click();
    list('review').find('[data-card-id="TND-147"]');
  });

  it('queues moves offline and replays them after reconnecting', () => {
    board();
    openDev();
    dev('Offline');
    cy.get('[data-testid=connection]').should('contain.text', 'Offline');
    drag('TND-147', 'review');
    card('TND-147').contains('Queued');
    cy.contains('1 change queued');
    dev(/^Live$/);
    cy.contains('[role=status]', '1 queued change replayed');
    card('TND-147').contains('Queued').should('not.exist');
    saved('TND-147');
    cy.reload();
    list('review').find('[data-card-id="TND-147"]');
  });

  it('adds a card, renames and archives a list, and filters', () => {
    board();
    list('todo').contains('button', 'Add card').click();
    cy.focused().type('Write release notes{enter}');
    list('todo').contains('[data-card-id^="TND-164"]', 'Write release notes');
    list('review').find('[aria-label="Review actions"]').click();
    cy.contains('[role=dialog] button', 'Rename list').click();
    cy.get('input[aria-label="List name"]').should('be.focused').clear().type('QA{enter}');
    list('review').contains('h2', 'QA');
    list('review').find('[aria-label="QA actions"]').click();
    cy.contains('[role=dialog] button', 'Archive list').click();
    list('review').should('not.exist');
    cy.contains('[role=status]', 'Archived list').contains('button', 'Undo').click();
    list('review').contains('h2', 'QA');
    cy.contains('button', 'My urgent work').click();
    cy.contains('button', /Clear · 3 of 17 shown/).click();
  });

  it('changes several cards at once', () => {
    board();
    cy.contains('button', /^Select$/).click();
    card('TND-152').click();
    card('TND-147').click();
    cy.contains('2 selected');
    cy.get('[aria-label="Bulk actions"]').contains('button', 'Move to').click();
    cy.contains('[role=dialog] button', 'Done').click();
    list('done').find('[data-card-id="TND-152"]');
    list('done').find('[data-card-id="TND-147"]');
  });
});

describe('Card', () => {
  it('opens by URL, edits fields, and closes with Escape', () => {
    visit('/b/sprint-4/c/TND-152');
    cy.get('[data-testid=card-pane]').as('pane').contains('Cypress: viewer cannot edit a board');
    cy.get('@pane').contains('button', 'Priority').click();
    cy.contains('[role=dialog] button', 'Urgent').click();
    cy.get('@pane').contains('button', 'Priority').should('contain.text', 'Urgent');
    cy.get('@pane').contains('button', /^Labels/).click();
    cy.get('input[aria-label="New label"]').type('e2e{enter}');
    cy.get('@pane').contains('#e2e');
    cy.get('input[aria-label="New label"]').type('{esc}');
    cy.get('[aria-label="Edit labels"]').should('not.exist');
    cy.get('@pane').should('exist');
    cy.get('input[aria-label="Add checklist item"]').type('First step{enter}');
    cy.get('@pane').contains('[role=checkbox]', 'First step').click().should('have.attr', 'aria-checked', 'true');
    cy.get('@pane').contains('button', 'Add description').click();
    cy.get('.ProseMirror').type('A short note');
    cy.get('@pane').contains('button', 'Save').click();
    cy.get('body').type('{esc}');
    cy.location('pathname').should('eq', '/b/sprint-4');
    saved('TND-152');
    visit('/b/sprint-4/c/TND-152');
    cy.get('[data-testid=card-pane]').should('contain.text', 'A short note').and('contain.text', 'First step').and('contain.text', 'Urgent');
  });

  it('comments with a mention, which notifies that person', () => {
    visit('/b/sprint-4/c/TND-142');
    cy.get('textarea[aria-label="Write a comment"]').type('Please check @Pri');
    cy.contains('#mention-list [role=option]', 'Priyanka Awachar').should('be.visible');
    cy.get('textarea').type('{enter}');
    cy.get('textarea').should('have.value', 'Please check @Priyanka ').type('when free{enter}');
    cy.contains('[data-testid=comment]', 'when free');
    cy.contains('[role=status]', 'Priyanka was notified');
    saved('TND-142');
    visit('/login', { signedOut: true });
    cy.get('input[type=email]').type('priyanka@team3.dev');
    cy.get('input[type=password]').type(PASSWORD);
    cy.contains('button', /^Log in$/).click();
    cy.get('[aria-label="Notifications, 1 unread"]').click();
    cy.contains('[data-testid=notification] button', 'Mimansa').should('contain.text', 'mentioned you in').click();
    cy.location('pathname').should('eq', '/b/sprint-4/c/TND-142');
    cy.contains('[data-testid=comment]', 'when free').contains('button', 'Delete').should('not.exist');
  });

  it('edits and deletes your own comment, with Undo', () => {
    visit('/b/sprint-4/c/TND-138');
    cy.contains('[data-testid=comment]', 'drop announcement').contains('button', 'Edit').click();
    cy.get('textarea[aria-label="Edit comment"]').clear().type('Shorter now{enter}');
    cy.contains('[data-testid=comment]', 'Shorter now').should('contain.text', '(edited)').contains('button', 'Delete').click();
    cy.contains('[data-testid=comment]', 'Shorter now').should('not.exist');
    cy.contains('[role=status]', 'Comment deleted').contains('button', 'Undo').click();
    cy.contains('[data-testid=comment]', 'Shorter now');
  });

  it('shows a conflict when a teammate changes the open card', () => {
    visit('/b/sprint-4/c/TND-131');
    cy.get('[data-testid=card-pane]').contains('Refresh-token rotation');
    openDev();
    dev('Conflict');
    cy.contains('[role=status]', 'Priyanka updated this card').contains('button', 'View change');
    cy.get('[data-testid=card-pane]').contains('changed the due date from Dec 3 to Dec 4');
    cy.get('[data-testid=card-pane]').contains('button', 'Got it').click();
  });
});

describe('Roles', () => {
  it('lets a viewer look but not change anything', () => {
    board({ role: 'viewer' });
    cy.contains('View only');
    ['Add card', 'Add list', 'Select', 'Invite'].forEach((name) => cy.contains('button', new RegExp(`^${name}$`)).should('not.exist'));
    drag('TND-152', 'review');
    list('todo').find('[data-card-id="TND-152"]');
    card('TND-152').focus();
    press('Space');
    said('View only');
    visit('/b/sprint-4/c/TND-152', { role: 'viewer' });
    cy.contains('You have view-only access');
    cy.get('textarea').should('not.exist');
    cy.get('[data-testid=card-pane]').contains('button', 'Priority').should('not.exist');
  });

  it('has the server refuse a viewer who bypasses the interface', () => {
    board({ role: 'viewer' });
    cy.window().then(async (win) => {
      // The instance the page loaded: Vite serves edited files under a new URL.
      const url = win.performance.getEntriesByType('resource').map((entry) => entry.name).find((name) => new URL(name).pathname === '/src/services/api/cards.js');
      const { cardsApi } = await new win.Function('url', 'return import(url)')(url);
      const error = await cardsApi.move('TND-152', { listId: 'done', position: 1 }).catch((e) => e);
      expect(error.status).to.equal(403);
    });
  });

  it('shows 403 on admin pages to members and lets owners in', () => {
    visit('/monitoring');
    cy.contains('This page is for admins');
    cy.contains('button', 'Ask for access').click();
    cy.contains('button', 'Request sent');
    visit('/monitoring', { role: 'owner' });
    cy.contains('h1', 'Monitoring');
    cy.get('nav [aria-label^="Members"]').should('exist');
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
