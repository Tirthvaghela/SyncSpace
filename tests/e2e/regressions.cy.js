// One test per issue found in the pre-commit review. They run against the mock backend, so
// they prove what the client does. They do not prove how the real server will behave.
const PASSWORD = 'syncspace-demo';
let problems;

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

function visit(path, { user, before } = {}) {
  cy.visit(path, {
    onBeforeLoad(win) {
      win.performance.setResourceTimingBufferSize(2000);
      win.localStorage.setItem('syncspace.mock.auto', 'off');
      if (user) win.localStorage.setItem('syncspace.mock.refresh', user);
      before?.(win);
    },
  });
}
function board(options) {
  visit('/b/sprint-4', options);
  cy.contains('[data-list-id]', 'To do').should('be.visible');
  cy.get('[data-testid=connection]').should('contain.text', 'Live');
  settle();
}
// Lets the room join finish, so each test starts from a settled connection.
const settle = () => cy.wait(700);
const inList = (id, listId) => cy.get(`[data-list-id="${listId}"] [data-card-id="${id}"]`, { timeout: 12000 }).should('exist');
const connection = (text) => cy.get('[data-testid=connection]', { timeout: 15000 }).should('contain.text', text);

// Runs `fn` with the app's own modules.
function app(fn) {
  return cy.window().then({ timeout: 20000 }, async (win) => {
    // After a file is edited, Vite serves it under a new URL. Import the one the page loaded,
    // or the test would talk to a second copy of the store.
    const loaded = win.performance.getEntriesByType('resource').map((entry) => entry.name).reverse();
    const load = (path) => new win.Function('url', 'return import(url)')(loaded.find((name) => new URL(name).pathname === path) ?? path);
    const names = {
      boards: '/src/stores/boardStore.js', auth: '/src/stores/authStore.js', ui: '/src/stores/uiStore.js',
      control: '/src/mocks/control.js', db: '/src/mocks/db.js', mock: '/src/mocks/broadcast.js', server: '/src/mocks/server.js',
      http: '/src/services/api/http.js', cards: '/src/services/api/cards.js', comments: '/src/services/api/comments.js',
      socket: '/src/services/socket/socket.js', connection: '/src/services/realtime/connection.js', ids: '/src/lib/ids.js',
    };
    const m = {};
    for (const [key, path] of Object.entries(names)) m[key] = await load(path);
    m.store = () => m.boards.useBoardStore.getState();
    m.set = (knobs) => m.control.useMockControl.setState(knobs);
    m.edit = (change) => { const db = m.db.readDb(); change(db); m.db.writeDb(db); };
    m.as = (userId, method, path, body) => m.server.handle({ method, path, userId, simulated: true, body });
    m.wait = (ms) => new Promise((resolve) => { win.setTimeout(resolve, ms); });
    m.win = win;
    return fn(m);
  });
}
const dbCard = (id, fn) => cy.window({ timeout: 10000 }).should((win) => {
  const db = JSON.parse(win.localStorage.getItem('syncspace.mock.db.v1'));
  fn(db.cards.find((c) => c.id === id));
});
const login = (email) => {
  cy.get('input[type=email]').type(email);
  cy.get('input[type=password]').type(PASSWORD);
  cy.contains('button', /^Log in$/).click();
};

describe('A: login return path', () => {
  ['//example.com', '//example.com/x', '/%2F%2Fexample.com', '/%5Cexample.com'].forEach((path) => {
    it(`falls back to Home instead of following ${path}`, () => {
      visit('/login', { user: 'none' });
      cy.contains('button', /^Log in$/);
      cy.window().then((win) => {
        win.history.replaceState({ ...win.history.state, usr: { from: path } }, '', '/login');
      });
      cy.reload();
      login('mimansa@team3.dev');
      cy.location('pathname').should('eq', '/home');
      cy.contains('h1', 'Mimansa');
    });
  });

  it('still returns to a normal page', () => {
    visit('/b/sprint-4', { user: 'none' });
    login('mimansa@team3.dev');
    cy.location('pathname').should('eq', '/b/sprint-4');
  });
});

describe('C1: order of writes', () => {
  it('never lets a retried write overwrite a newer one', () => {
    board();
    app(async (m) => {
      m.set({ offline: true });
      m.store().moveCard('TND-152', 'review', null, { quiet: true });
      m.store().moveCard('TND-152', 'done', null, { quiet: true });
      await m.wait(450); // the first request has failed; the second must not go ahead of it
      m.set({ offline: false });
    });
    dbCard('TND-152', (card) => expect(card.listId).to.equal('done'));
    cy.wait(4000);
    dbCard('TND-152', (card) => expect(card.listId).to.equal('done'));
    inList('TND-152', 'done');
  });
});

describe('C1: slow requests', () => {
  it('holds a second write to the same card until the first has finished', () => {
    board();
    app(async (m) => {
      m.set({ latency: 1200 });
      m.store().moveCard('TND-152', 'review', null, { quiet: true });
      await m.wait(50);
      m.set({ latency: 0 }); // without ordering, the second request would overtake the first
      m.store().moveCard('TND-152', 'done', null, { quiet: true });
      await m.wait(2500);
      expect(m.db.readDb().cards.find((c) => c.id === 'TND-152').listId).to.equal('done');
    });
  });
});

describe('C2: stuck queue', () => {
  it('keeps retrying when the API was down but the socket stayed up', () => {
    board();
    app(async (m) => {
      m.set({ offline: true });
      m.store().moveCard('TND-152', 'done', null, { quiet: true });
      await m.wait(5000);
      m.set({ offline: false });
      await m.wait(9000);
      expect(m.db.readDb().cards.find((c) => c.id === 'TND-152').listId).to.equal('done');
      expect(m.store().status['TND-152']).to.equal(undefined);
    });
  });
});

describe('C3: missed events', () => {
  it('reloads the board when a later event shows that one was missed', () => {
    board();
    app(async (m) => {
      // A change whose event never arrives, followed by a write of our own.
      m.edit((db) => { db.boards[0].version += 1; db.cards.find((c) => c.id === 'TND-145').listId = 'done'; });
      m.store().updateCard('TND-152', { priority: 'low' });
    });
    inList('TND-145', 'done');
  });

  it('does not let a write response hide changes missed while disconnected', () => {
    board();
    app(async (m) => {
      m.set({ latency: 600 });
      m.store().updateCard('TND-152', { priority: 'low' });
      await m.wait(50);
      m.mock.setMockConnection('reconnecting');
      m.set({ offline: false }); // the socket is down but the request still completes
      m.as('tv', 'PATCH', '/cards/TND-145/move', { listId: 'done', position: 50 });
      await m.wait(1000);
      m.mock.setMockConnection('live');
    });
    inList('TND-145', 'done');
  });

  it('ignores an event older than the board it already has', () => {
    board();
    app(async (m) => {
      const old = structuredClone(m.store().cards['TND-145']);
      m.as('tv', 'PATCH', '/cards/TND-145/move', { listId: 'done', position: 50 });
      await m.wait(300);
      m.mock.deliver('card:updated', { boardId: 'sprint-4', version: 1, actorId: 'tv', card: old, previous: {} });
      await m.wait(300);
      expect(m.store().cards['TND-145'].listId).to.equal('done');
    });
  });
});

describe('C4: someone else signs in', () => {
  it('signs this tab out at the next refresh, without writing as the other person', () => {
    board();
    app(async (m) => {
      const before = m.db.readDb().activity.length;
      m.win.localStorage.setItem('syncspace.mock.refresh', 'tv');
      m.http.setAccessToken('mock.mp.1'); // expired
      const error = await m.cards.cardsApi.update('TND-152', { changes: { priority: 'urgent' }, clientMutationId: 'c4' }).catch((e) => e);
      expect(error.status).to.equal(401);
      expect(m.db.readDb().activity.length, 'writes made as the other person').to.equal(before);
    });
    cy.location('pathname').should('eq', '/login');
    cy.contains('Someone else signed in to SyncSpace in this browser, so this tab was signed out.');
  });

  it('signs this tab out as soon as another tab signs in as someone else', () => {
    board();
    cy.window().then((win) => { new win.BroadcastChannel('syncspace.session').postMessage({ userId: 'tv' }); });
    cy.location('pathname').should('eq', '/login');
    cy.contains('Someone else signed in');
  });

  it('stays signed in when the same person signs in elsewhere', () => {
    board();
    cy.window().then((win) => { new win.BroadcastChannel('syncspace.session').postMessage({ userId: 'mp' }); });
    cy.wait(500);
    cy.location('pathname').should('eq', '/b/sprint-4');
  });

  it('does not send unsent writes as the next person to sign in', () => {
    board();
    app(async (m) => {
      m.set({ offline: true });
      m.store().moveCard('TND-152', 'done', null, { quiet: true });
      await m.wait(400);
      m.auth.useAuthStore.getState().clear();
      m.set({ offline: false });
    });
    login('priyanka@team3.dev');
    cy.location('pathname').should('eq', '/b/sprint-4');
    cy.wait(3000);
    dbCard('TND-152', (card) => expect(card.listId).to.equal('todo'));
  });
});

describe('C5: access that ends', () => {
  const unshare = (m) => m.edit((db) => { db.boards[0].sharedWithGuests = false; });

  it('stops showing a cached board after a role change', () => {
    board();
    app(async (m) => {
      m.set({ role: 'viewer' });
      unshare(m);
      await m.connection.refreshRole();
    });
    cy.contains("You can't open this board");
    cy.get('[data-card-id]').should('not.exist');
  });

  it('stops showing a cached board when loading it is refused', () => {
    board();
    app(async (m) => {
      m.set({ role: 'viewer', ignoreJoin: true }); // so only the load can say no
      unshare(m);
      await m.store().open('sprint-4');
    });
    cy.contains("You can't open this board");
    cy.get('[data-card-id]').should('not.exist');
  });

  it('stops showing it when a reconnect is refused', () => {
    board();
    app(async (m) => {
      m.set({ role: 'viewer' });
      unshare(m);
      m.mock.setMockConnection('offline');
      m.mock.setMockConnection('live');
    });
    cy.contains("You can't open this board");
    cy.get('[data-card-id]').should('not.exist');
  });

  it('stops showing it when a write is refused', () => {
    board();
    app(async (m) => {
      m.set({ role: 'viewer' });
      unshare(m);
      m.store().moveCard('TND-152', 'done', null, { quiet: true });
    });
    cy.contains("You can't open this board");
    cy.get('[data-card-id]').should('not.exist');
  });
});

describe('C6: socket authentication', () => {
  it('sends the current token on every connection attempt', () => {
    board();
    app((m) => {
      let options;
      m.socket.createRealSocket((url, given) => { options = given; return {}; }, 'http://socket.test');
      const sent = [];
      m.http.setAccessToken('first');
      options.auth((payload) => sent.push(payload.token));
      m.http.setAccessToken('second');
      options.auth((payload) => sent.push(payload.token));
      expect(sent).to.deep.equal(['first', 'second']);
    });
  });

  it('gets a new token and reconnects after the server refuses the connection', () => {
    board();
    app((m) => {
      m.http.setAccessToken('mock.mp.1');
      m.mock.refuseConnection();
    });
    connection('Reconnecting');
    connection('Live');
    app((m) => expect(m.http.getAccessToken()).to.match(/^mock\.mp\.\d{13}$/));
  });

  it('signs out when the session itself has ended', () => {
    board();
    app((m) => {
      m.win.localStorage.setItem('syncspace.mock.refresh', 'none');
      m.mock.refuseConnection();
    });
    cy.location('pathname', { timeout: 10000 }).should('eq', '/login');
  });
});

describe('C7: unanswered board:join', () => {
  it('stops waiting, says so, and recovers once the server answers', () => {
    board();
    app((m) => {
      m.set({ ignoreJoin: true });
      m.mock.setMockConnection('offline');
      m.mock.setMockConnection('live');
    });
    connection('Offline');
    app((m) => m.set({ ignoreJoin: false }));
    connection('Live');
  });

  it('lets the person try again at once', () => {
    board();
    app(async (m) => {
      const ui = m.ui.useUiStore;
      m.set({ ignoreJoin: true, latency: 0 });
      m.mock.setMockConnection('offline');
      m.mock.setMockConnection('live');
      await m.wait(5300); // the join has timed out; the automatic retry is still 1.7 s away
      expect(ui.getState().connection).to.equal('offline');
      m.set({ ignoreJoin: false });
      const button = [...m.win.document.querySelectorAll('button')].find((b) => b.textContent === 'Try again');
      button.click();
      await m.wait(700);
      expect(ui.getState().connection).to.equal('live');
    });
  });
});

describe('C8: changes made while a board opens', () => {
  it('reloads when the board changed between loading and joining', () => {
    visit('/boards');
    cy.contains('a', 'Sprint 4').should('be.visible');
    app((m) => m.set({ latency: 0, joinLatency: 1500 }));
    cy.contains('a', 'Sprint 4').click();
    inList('TND-145', 'review');
    app((m) => m.as('tv', 'PATCH', '/cards/TND-145/move', { listId: 'done', position: 50 }));
    inList('TND-145', 'done');
  });
});

describe('C9: logging out while the server is unreachable', () => {
  it('explains what happened and stays signed in', () => {
    board();
    app((m) => m.set({ offline: true }));
    cy.get('[aria-label^="Account"]').click();
    cy.contains('button', 'Log out').click();
    cy.contains('[role=status]', "Couldn't log out.");
    cy.location('pathname').should('eq', '/b/sprint-4');
  });
});

describe('C11: leaving a board', () => {
  it('does not rejoin it after reconnecting somewhere else', () => {
    board();
    cy.get('nav a[href="/home"]').first().click();
    cy.contains('h1', 'Mimansa');
    app(async (m) => {
      expect(m.store().activeId).to.equal(null);
      m.set({ ignoreJoin: true }); // a join would now leave the app waiting
      m.mock.setMockConnection('offline');
      m.mock.setMockConnection('live');
      await m.wait(800);
      expect(m.ui.useUiStore.getState().connection).to.equal('live');
    });
  });

  it('receives nothing for a board it left', () => {
    board();
    cy.get('nav a[href="/home"]').first().click();
    cy.contains('h1', 'Mimansa');
    app(async (m) => {
      m.as('tv', 'PATCH', '/cards/TND-145/move', { listId: 'done', position: 50 });
      await m.wait(300);
      expect(m.store().cards['TND-145'].listId).to.equal('review');
      expect(m.ui.useUiStore.getState().toasts).to.deep.equal([]);
    });
  });
});

describe('C11: board:leave in the mock', () => {
  it('stops the mock sending events for that board', () => {
    board();
    app(async (m) => {
      const socket = await m.socket.getSocket();
      m.win.received = [];
      socket.on('card:moved', ({ card }) => m.win.received.push(card.id));
      m.as('tv', 'PATCH', '/cards/TND-145/move', { listId: 'done', position: 50 });
      expect(m.win.received).to.deep.equal(['TND-145']);
    });
    cy.get('nav a[href="/home"]').first().click();
    cy.contains('h1', 'Mimansa');
    app((m) => {
      m.as('tv', 'PATCH', '/cards/TND-150/move', { listId: 'done', position: 60 });
      expect(m.win.received).to.deep.equal(['TND-145']);
    });
  });
});

describe('D: mock access checks', () => {
  it('refuses board:join without access, and for a board that does not exist', () => {
    board();
    app(async (m) => {
      const join = (boardId) => new Promise((resolve) => { m.mock.createMockSocket(m.http.getAccessToken).emit('board:join', { boardId }, resolve); });
      expect((await join('sprint-4')).version).to.be.a('number');
      expect((await join('nope')).error.status).to.equal(404);
      m.set({ role: 'viewer' });
      m.edit((db) => { db.boards[0].sharedWithGuests = false; });
      expect((await join('sprint-4')).error.status).to.equal(403);
    });
  });

  it('refuses board:join without a valid token', () => {
    board();
    app(async (m) => {
      const ack = await new Promise((resolve) => { m.mock.createMockSocket(() => 'mock.mp.1').emit('board:join', { boardId: 'sprint-4' }, resolve); });
      expect(ack.error.status).to.equal(403);
    });
  });

  it('stops sending board events once access has ended', () => {
    board();
    app(async (m) => {
      m.set({ role: 'viewer' });
      m.edit((db) => { db.boards[0].sharedWithGuests = false; });
      m.as('tv', 'PATCH', '/cards/TND-145/move', { listId: 'done', position: 50 });
      await m.wait(300);
      expect(m.store().cards['TND-145'].listId).to.equal('review');
    });
  });

  ['mention', 'comment', 'assignment'].forEach((type) => {
    it(`does not send a ${type} notification to someone who cannot open the board`, () => {
      board();
      app(async (m) => {
        m.edit((db) => {
          db.memberships.find((x) => x.userId === 'pa').role = 'viewer';
          db.boards[0].sharedWithGuests = false;
          if (type === 'comment') db.cards.find((c) => c.id === 'TND-152').assigneeIds = ['pa'];
        });
        if (type === 'assignment') await m.cards.cardsApi.update('TND-152', { changes: { assigneeIds: ['pa'] }, clientMutationId: 'd' });
        else {
          const { mentioned } = await m.comments.commentsApi.create('TND-152', { text: type === 'mention' ? '@Priyanka secret' : 'secret', reply: false, clientMutationId: 'd' });
          expect(mentioned).to.deep.equal([]);
        }
        expect(m.db.readDb().notifications.filter((n) => n.userId === 'pa')).to.deep.equal([]);
      });
    });
  });

  it('only says someone was notified when the server did', () => {
    visit('/b/sprint-4/c/TND-152');
    cy.get('textarea[aria-label="Write a comment"]').should('be.visible');
    settle();
    app((m) => m.edit((db) => {
      db.memberships.find((x) => x.userId === 'pa').role = 'viewer';
      db.boards[0].sharedWithGuests = false;
    }));
    cy.get('textarea').type('@Priyanka hello{enter}');
    cy.contains('[data-testid=comment]', 'hello');
    cy.wait(1200);
    cy.contains('was notified').should('not.exist');
  });
});

describe('D: repeated requests', () => {
  it('returns the original result instead of doing the work twice', () => {
    board();
    app(async (m) => {
      const card = { listId: 'todo', title: 'Once', position: 50, clientMutationId: 'same' };
      const first = await m.cards.cardsApi.create('sprint-4', card);
      const version = m.db.readDb().boards[0].version;
      // Same content in another key order.
      const second = await m.cards.cardsApi.create('sprint-4', { clientMutationId: 'same', position: 50, title: 'Once', listId: 'todo' });
      expect(second).to.deep.equal(first);
      const db = m.db.readDb();
      expect(db.cards.filter((c) => c.title === 'Once').length).to.equal(1);
      expect(db.boards[0].version).to.equal(version);
      const comment = { id: 'c_same', text: 'once', reply: false, clientMutationId: 'same-comment' };
      await m.comments.commentsApi.create('TND-152', comment);
      await m.comments.commentsApi.create('TND-152', comment);
      expect(m.db.readDb().comments.filter((c) => c.id === 'c_same').length).to.equal(1);
    });
  });

  it('refuses the same id with a different payload or on a different route', () => {
    board();
    app(async (m) => {
      const send = (title) => m.cards.cardsApi.create('sprint-4', { listId: 'todo', title, position: 50, clientMutationId: 'reused' });
      await send('One');
      expect((await send('Two').catch((e) => e)).status).to.equal(409);
      const other = await m.cards.cardsApi.update('TND-152', { changes: { priority: 'low' }, clientMutationId: 'reused' }).catch((e) => e);
      expect(other.status).to.equal(409);
      expect(m.db.readDb().cards.some((c) => c.title === 'Two')).to.equal(false);
    });
  });

  it('keeps ids of different people apart', () => {
    board();
    app((m) => {
      const body = { listId: 'todo', title: 'Shared id', position: 50, clientMutationId: 'everyone' };
      m.as('tv', 'POST', '/boards/sprint-4/cards', body);
      m.as('pa', 'POST', '/boards/sprint-4/cards', body);
      expect(m.db.readDb().cards.filter((c) => c.title === 'Shared id').length).to.equal(2);
    });
  });

  it('does not replay a result to someone who has lost access', () => {
    board();
    app(async (m) => {
      const body = { listId: 'todo', title: 'Gone', position: 50, clientMutationId: 'lost-access' };
      await m.cards.cardsApi.create('sprint-4', body);
      m.set({ role: 'viewer' });
      m.edit((db) => { db.boards[0].sharedWithGuests = false; });
      expect((await m.cards.cardsApi.create('sprint-4', body).catch((e) => e)).status).to.equal(403);
    });
  });

  it('lets a failed request be repeated', () => {
    board();
    app(async (m) => {
      const body = { listId: 'todo', title: 'Second try', position: 50, clientMutationId: 'after-failure' };
      m.set({ role: 'viewer' });
      expect((await m.cards.cardsApi.create('sprint-4', body).catch((e) => e)).status).to.equal(403);
      m.set({ role: 'member' });
      expect((await m.cards.cardsApi.create('sprint-4', body)).card.title).to.equal('Second try');
    });
  });

  it('creates one card when the response is lost and the client retries', () => {
    board();
    app((m) => m.set({ loseResponse: true }));
    cy.get('[data-list-id="todo"]').contains('button', 'Add card').click();
    cy.focused().type('Lost and found{enter}');
    cy.wait(5000);
    cy.get('[data-card-id^="TND-"]').filter(':contains("Lost and found")').should('have.length', 1);
    cy.get('[data-card-id^="new_"]').should('not.exist');
    app((m) => expect(m.db.readDb().cards.filter((c) => c.title === 'Lost and found').length).to.equal(1));
  });
});

describe('F: browser compatibility', () => {
  it('works without crypto.randomUUID and Array.prototype.toSpliced', () => {
    const before = (win) => {
      Object.defineProperty(win.Crypto.prototype, 'randomUUID', { value: undefined });
      delete win.Array.prototype.toSpliced;
    };
    board({ before });
    app((m) => {
      expect(m.win.crypto.randomUUID).to.equal(undefined);
      const ids = Array.from({ length: 200 }, () => m.ids.uuid());
      ids.forEach((id) => expect(id).to.match(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/));
      expect(new Set(ids).size).to.equal(200);
    });
    cy.get('[data-list-id="todo"]').contains('button', 'Add card').click();
    cy.focused().type('Plain HTTP{enter}');
    cy.contains('[data-card-id^="TND-"]', 'Plain HTTP');
    visit('/b/sprint-4/c/TND-138', { before });
    cy.window().then((win) => expect(win.Array.prototype.toSpliced).to.equal(undefined));
    cy.contains('[data-testid=comment]', 'drop announcement').contains('button', 'Delete').click();
    cy.contains('[role=status]', 'Comment deleted').contains('button', 'Undo').click();
    cy.contains('[data-testid=comment]', 'drop announcement');
  });
});
