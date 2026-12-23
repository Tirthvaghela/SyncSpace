// The public landing page at "/" and the About page at "/about"
// (client/src/features/landing/), from the design reference (SyncSpace.html), against the MOCK
// backend: signed out and signed in, links, section anchors and layout at three widths.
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

const visit = (path, { signedIn = false } = {}) => cy.visit(path, {
  onBeforeLoad(win) {
    win.localStorage.setItem('syncspace.mock.auto', 'off');
    if (!signedIn) win.localStorage.setItem('syncspace.mock.refresh', 'none');
  },
});
const noSideScroll = () => cy.document().then((doc) => {
  expect(doc.documentElement.scrollWidth, 'no horizontal page scroll').to.be.at.most(doc.documentElement.clientWidth);
});

describe('Landing page', () => {
  it('is the root page when signed out: no redirect, every section, sign-up and log-in links', () => {
    visit('/');
    cy.location('pathname').should('eq', '/');
    cy.contains('h1', 'Plan it. Write it.').should('be.visible');
    for (const title of ['Three tools.', 'How it works', 'Everything the team touches', 'Who can do what', 'How we ship']) {
      cy.contains('h2', title).should('exist');
    }
    // The team is on the About page only.
    cy.get('#team').should('not.exist');
    cy.contains('Tirth Vaghela').should('not.exist');
    cy.get('main').contains('a', 'Create a workspace').should('have.attr', 'href', '/signup');
    cy.get('header').contains('a', 'Log in').should('have.attr', 'href', '/login');
    cy.get('header').contains('a', 'Open SyncSpace').should('not.exist');
    // Nothing the product doesn't have.
    cy.contains(/integrations|GitHub · Slack|Tandem/i).should('not.exist');
    cy.get('header').contains('a', 'Log in').click();
    cy.location('pathname').should('eq', '/login');
  });

  it('header links jump to their sections; See how it works too', () => {
    visit('/');
    [['How it works', 'how'], ['Features', 'features'], ['Roles', 'roles'], ['How we ship', 'ship']].forEach(([label, id]) => {
      cy.get('nav[aria-label="Sections"]').contains('a', label).should('have.attr', 'href', `#${id}`);
      cy.get(`#${id}`).should('exist');
    });
    cy.contains('a', 'See how it works').click();
    cy.location('hash').should('eq', '#how');
    cy.get('#how').then(($el) => expect($el[0].getBoundingClientRect().top).to.be.lessThan(200));
  });

  it('font pairing: condensed Archivo headings, their highlighted words in the italic serif', () => {
    visit('/');
    cy.get('h1').should('have.css', 'font-family').and('match', /^Archivo/);
    cy.get('h1 .font-accent').should('have.css', 'font-style', 'italic').and('have.css', 'font-family').and('match', /^"Instrument Serif"/);
    cy.get('h2 .font-accent').should('have.length', 5);
    cy.document().its('fonts').invoke('check', 'italic 40px "Instrument Serif"').should('equal', true);
  });

  it('wide screens: the sections use the full width, not a centred column', () => {
    cy.viewport(1920, 1000);
    visit('/');
    cy.get('h1').then(($h) => expect($h[0].getBoundingClientRect().left).to.be.lessThan(80));
    cy.get('#features .grid').then(($g) => expect($g[0].getBoundingClientRect().width).to.be.greaterThan(1700));
    visit('/about');
    cy.get('#inside-title').parents('section').find('ul').first().then(($u) => expect($u[0].getBoundingClientRect().width).to.be.greaterThan(1700));
    noSideScroll();
  });

  it('the roles table matches the permission rules', () => {
    visit('/');
    cy.get('#roles table').within(() => {
      cy.contains('th', 'Create and edit boards, cards, notes').parent().find('td').then(($td) => {
        expect([...$td].map((td) => td.innerText.trim())).to.deep.equal(['Yes', 'Yes', 'No']);
      });
      cy.contains('th', 'View boards and notes').parent().find('td').last().should('contain.text', 'Shared only');
    });
  });

  it('signed in: still shown at "/", with a way into the app', () => {
    visit('/', { signedIn: true });
    cy.get('header').contains('a', 'Open SyncSpace').should('have.attr', 'href', '/home');
    cy.get('header').contains('a', 'Log in').should('not.exist');
    cy.location('pathname').should('eq', '/');
    cy.get('main').contains('a', 'Open SyncSpace').click();
    cy.location('pathname').should('eq', '/home');
  });

  it('stays light, and so does About, when the app theme is dark', () => {
    visit('/');
    cy.document().then((doc) => { doc.documentElement.dataset.theme = 'dark'; });
    cy.contains('h1', 'Plan it. Write it.').should('have.css', 'color', 'rgb(11, 16, 32)');
    cy.get('h1').closest('.theme-light').should('have.css', 'background-color', 'rgb(230, 233, 245)');
    cy.get('header').first().should('have.css', 'background-color', 'rgb(255, 255, 255)');
    cy.get('footer').contains('a', 'About').click();
    cy.document().then((doc) => { doc.documentElement.dataset.theme = 'dark'; });
    cy.contains('h1', 'Real-Time Collaboration').should('have.css', 'color', 'rgb(11, 16, 32)');
    cy.get('.lanyard-theme').should('have.css', 'background-color', 'rgb(255, 255, 255)');
    cy.contains('h3', 'The problem').should('have.css', 'color', 'rgb(11, 16, 32)');
  });

  it('footer About link opens the About page', () => {
    visit('/');
    cy.get('footer').contains('a', 'About').click();
    cy.location('pathname').should('eq', '/about');
    cy.contains('h1', 'Real-Time Collaboration Platform').should('be.visible');
  });

  [['desktop', 1440, 900], ['tablet', 820, 1180], ['phone', 390, 844]].forEach(([name, width, height]) => {
    it(`${name} (${width}px): no sideways scroll on either page`, () => {
      cy.viewport(width, height);
      visit('/');
      cy.contains('h1', 'Plan it. Write it.').should('be.visible');
      noSideScroll();
      cy.get('nav[aria-label="Sections"]').should(width >= 1024 ? 'be.visible' : 'not.be.visible');
      visit('/about');
      cy.contains('h1', 'Real-Time Collaboration').should('be.visible');
      noSideScroll();
    });
  });
});

describe('About page', () => {
  it('explains SyncSpace in full, on the log-in page background, and links back', () => {
    visit('/about');
    cy.contains('SyncSpace is one workspace').should('be.visible');
    cy.get('main h2').then(($h) => {
      expect([...$h].map((h) => h.textContent)).to.deep.equal(['One place, live', 'Everything in one workspace', 'The stack', 'The people behind it', 'See it working']);
    });
    cy.get('main dl dd.display').then(($d) => expect([...$d].map((d) => d.textContent)).to.deep.equal(['25 days', '5 people', '4 views', '4 roles']));
    cy.get('#inside-title').parents('section').find('ul > li h3').should('have.length', 6);
    cy.contains('h3', 'Secure').parent().find('li').should('have.length', 6);
    cy.contains('ONE CARD MOVE').should('not.exist');
    // The log-in page's moving background, fixed behind the page.
    cy.get('.auth-mesh').should('have.css', 'position', 'fixed').find('path.backdrop-line').should('have.length', 10);
    cy.get('main a').each(($a) => expect($a.attr('href')).to.match(/^(\/|\/signup|\/home|https:\/\/github\.com\/[\w-]+)$/));
    cy.get('header').contains('a', 'Create a workspace').should('have.attr', 'href', '/signup');
    cy.get('header a[aria-label="SyncSpace home"]').click();
    cy.location('pathname').should('eq', '/');
  });

  // The team on the lanyard rail (client/src/components/ui/team-lanyard-rail.jsx, TeamRail.jsx).
  const rail = '[data-slot=team-lanyard-rail]';
  const badge = (i) => `[data-badge="${i}"]`;
  const reducedMotion = (win) => {
    const real = win.matchMedia.bind(win);
    win.matchMedia = (query) => (query.includes('prefers-reduced-motion')
      ? { matches: true, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }
      : real(query));
  };

  it('team rail: the five real members, with no fake codes, demo people or placeholder links', () => {
    visit('/about');
    cy.get(rail).scrollIntoView();
    cy.get(`${rail} [data-badge]`).then(($b) => {
      expect($b[0].getBoundingClientRect().width, 'badges are larger than the component default (124 px)').to.be.greaterThan(170);
      expect([...$b].map((b) => b.getAttribute('aria-label'))).to.deep.equal([
        'Tirth Vaghela, Backend APIs and authentication',
        'Mimansa Patle, Database design, search and testing',
        'Priyanka Awachar, Frontend: boards and drag-and-drop UI',
        'Aadarsh Tripathi, Real-time features and live notes',
        'Manish Sunil Chaudhari, DevOps: Docker, CI/CD, monitoring',
      ]);
    });
    cy.get(`${rail} svg[viewBox="-1 -1 23 23"]`).should('not.exist'); // no QR pattern
    cy.get(`${rail} [data-face=front] svg[preserveAspectRatio=none]`).should('not.exist'); // no barcode
    cy.get('a[href="#"], a:not([href])').should('not.exist');
    cy.contains(/Acme|Lindqvist|We're hiring/).should('not.exist');
    cy.get(`${rail} img`).each(($img) => expect($img.attr('src')).to.match(/^data:image\/svg\+xml/));
    cy.get(rail).find('[data-face=back]').first().should('contain.text', 'Leads the project');
    // Each back carries a real QR code of the person's GitHub profile, black on white.
    cy.get(`${rail} svg[data-qr]`).should('have.length', 5).then(($qr) => {
      expect([...$qr].map((q) => q.getAttribute('aria-label'))).to.deep.equal([
        'QR code: Tirth Vaghela on GitHub', 'QR code: Mimansa Patle on GitHub', 'QR code: Priyanka Awachar on GitHub',
        'QR code: Aadarsh Tripathi on GitHub', 'QR code: Manish Sunil Chaudhari on GitHub',
      ]);
      expect(getComputedStyle($qr[0]).backgroundColor).to.equal('rgb(255, 255, 255)');
    });
  });

  it('team rail: a flipped badge links to that person on GitHub', () => {
    visit('/about');
    cy.get(badge(3)).focus().trigger('click', { detail: 0 });
    cy.get(`${rail} [data-links] a`).should('have.attr', 'href', 'https://github.com/Aadarsh025').and('contain.text', 'GitHub');
  });

  it('team rail, keyboard: focus a badge, flip it, turn it back, and move along with the arrows', () => {
    visit('/about');
    cy.get(badge(0)).focus();
    cy.get(rail).should('have.attr', 'data-active', '0');
    // Enter or Space on a button is a click with detail 0.
    cy.get(badge(0)).trigger('click', { detail: 0 });
    cy.get(badge(0)).should('have.attr', 'aria-pressed', 'true');
    cy.get(rail).should('have.attr', 'data-flipped', '0').and('contain.text', 'press Esc to turn it back');
    cy.get(badge(0)).trigger('keydown', { key: 'Escape' });
    cy.get(badge(0)).should('have.attr', 'aria-pressed', 'false');
    cy.get(badge(0)).trigger('keydown', { key: 'ArrowRight' });
    cy.focused().should('have.attr', 'data-badge', '1');
    cy.get(rail).should('have.attr', 'data-active', '1').and('contain.text', 'Mimansa Patle — Database design, search and testing');
    cy.focused().trigger('keydown', { key: 'End' });
    cy.focused().should('have.attr', 'data-badge', '4');
    cy.focused().trigger('keydown', { key: 'Home' });
    cy.focused().should('have.attr', 'data-badge', '0');
  });

  it('team rail, mouse: clicking a badge flips it, clicking again turns it back', () => {
    visit('/about');
    cy.get(rail).scrollIntoView();
    cy.get(badge(2)).click();
    cy.get(badge(2)).should('have.attr', 'aria-pressed', 'true');
    cy.get(badge(2)).click();
    cy.get(badge(2)).should('have.attr', 'aria-pressed', 'false');
  });

  it('team rail, autoplay: flips on its own while on screen, and stops for good once the visitor interacts', () => {
    visit('/about');
    cy.get(rail).scrollIntoView();
    cy.get(rail).invoke({ timeout: 8000 }, 'attr', 'data-flipped').should('not.equal', '');
    cy.get(rail).trigger('pointerdown', { pointerId: 9, button: 0, pointerType: 'mouse' });
    cy.get(rail).invoke('attr', 'data-flipped').then((flipped) => {
      cy.wait(4500); // longer than one autoplay turn (3.2 s)
      cy.get(rail).should('have.attr', 'data-flipped', flipped);
    });
  });

  it('team rail, reduced motion: nothing moves on its own', () => {
    cy.visit('/about', {
      onBeforeLoad(win) {
        win.localStorage.setItem('syncspace.mock.auto', 'off');
        win.localStorage.setItem('syncspace.mock.refresh', 'none');
        reducedMotion(win);
      },
    });
    cy.get(rail).scrollIntoView();
    cy.wait(3000);
    cy.get(rail).should('have.attr', 'data-active', '').and('have.attr', 'data-flipped', '');
    // Still usable: a badge flips straight away.
    cy.get(badge(3)).focus().trigger('click', { detail: 0 });
    cy.get(badge(3)).should('have.attr', 'aria-pressed', 'true');
  });

  it('team rail, phone: a carousel with a dot for each person', () => {
    cy.viewport(390, 844);
    visit('/about');
    cy.get(rail).should('have.attr', 'data-mode', 'carousel');
    cy.get(`${rail} [role=group][aria-label=Show] button`).should('have.length', 5);
    cy.get(`${rail} button[aria-label="Show Aadarsh Tripathi"]`).click();
    cy.get(rail).should('have.attr', 'data-active', '3');
    noSideScroll();
  });
});
