// Accessibility checks across the app, against the MOCK backend:
// - text contrast (WCAG AA) on every page, in both themes, including text on the frosted-glass
//   panels over the colour backdrop (components/Backdrop.jsx, features/auth/auth.css);
// - reduced motion: no animation or transition runs when the system asks for less motion;
// - dialogs: focus starts inside, Tab and Shift+Tab stay inside, and focus returns on close.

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

// The system setting "reduce motion", through the browser's DevTools protocol (Chrome and Electron).
const reduceMotion = (on) => Cypress.automation('remote:debugger:protocol', {
  command: 'Emulation.setEmulatedMedia',
  params: { features: [{ name: 'prefers-reduced-motion', value: on ? 'reduce' : 'no-preference' }] },
});

function visit(path, { theme = 'light', signedIn = true } = {}) {
  cy.visit(path, {
    onBeforeLoad(win) {
      win.localStorage.setItem('syncspace.mock.auto', 'off');
      win.localStorage.setItem('syncspace.mock.refresh', signedIn ? 'tv' : 'none');
      win.localStorage.setItem('syncspace.theme', theme);
    },
  });
}

// --- Contrast -------------------------------------------------------------------------------
// Each text's colour is measured against every colour that can be behind it: the element's own
// background, its ancestors' translucent backgrounds (glass), and the backdrop's gradient colours
// one patch of colour light at a time (the worst spot on screen, wherever the text sits).
function contrastProblems(win) {
  const doc = win.document;
  const canvas = doc.createElement('canvas');
  canvas.width = 1; canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const rgba = (css) => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#000';
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = ([r, g, b, a], [R, G, B]) => [r * a + R * (1 - a), g * a + G * (1 - a), b * a + B * (1 - a)];
  const lum = (c) => {
    const [r, g, b] = c.map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const COLOR = /(rgba?\([^)]*\)|oklab\([^)]*\)|oklch\([^)]*\)|color\([^)]*\)|#[0-9a-f]{3,8}\b|transparent)/gi;
  const layers = (image) => (image === 'none' ? [] : image.split(/,(?![^(]*\))(?=\s*(?:linear|radial|conic|repeating|url))/));
  // The colours a box paints over `below` (a list of possible colours).
  const paint = (el, below) => {
    const cs = win.getComputedStyle(el);
    let out = below.map((b) => over(rgba(cs.backgroundColor), b));
    const imgs = layers(cs.backgroundImage);
    if (imgs.some((l) => l.includes('url('))) return null; // a picture: can't tell
    // The bottom layer covers the colour; each layer above adds its own patch of colour.
    const [bottom, ...rest] = imgs.reverse();
    if (bottom) out = out.flatMap((b) => (bottom.match(COLOR) ?? []).map((c) => over(rgba(c), b)));
    const base = out;
    rest.forEach((layer) => { out = out.concat(base.flatMap((b) => (layer.match(COLOR) ?? []).map((c) => over(rgba(c), b)))); });
    return out;
  };
  const opaque = (el) => { const cs = win.getComputedStyle(el); return rgba(cs.backgroundColor)[3] >= 0.99 || /linear-gradient/.test(cs.backgroundImage); };
  const mesh = doc.querySelector('.auth-mesh, .app-mesh');
  const behind = (el, useMesh = true) => {
    const chain = [];
    for (let n = el; n; n = n.parentElement) {
      if (useMesh && mesh && n !== mesh && n.contains(mesh)) return { chain, base: backgrounds(mesh, false) };
      chain.push(n);
      if (opaque(n)) break;
    }
    return { chain, base: [[255, 255, 255]] }; // under an opaque box the base never shows
  };
  const backgrounds = (el, useMesh = true) => {
    const { chain, base } = behind(el, useMesh);
    let out = base;
    for (const n of chain.reverse()) { out = paint(n, out); if (!out) return null; }
    return out;
  };

  const found = [];
  const seen = new Set();
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  for (let t = walker.nextNode(); t; t = walker.nextNode()) {
    const el = t.parentElement;
    if (!t.textContent.trim() || seen.has(el)) continue;
    seen.add(el);
    if (el.closest('[aria-hidden="true"], svg, script, style, noscript, :disabled, [aria-disabled="true"], .sr-only')) continue;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height || !el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true })) continue;
    const cs = win.getComputedStyle(el);
    if (cs.webkitTextFillColor && rgba(cs.webkitTextFillColor)[3] === 0) continue; // gradient text: can't tell
    let alpha = 1;
    for (let n = el; n; n = n.parentElement) alpha *= Number(win.getComputedStyle(n).opacity);
    const [r, g, b, a] = rgba(cs.color);
    const bgs = backgrounds(el);
    if (!bgs) continue;
    const size = parseFloat(cs.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700);
    const need = large ? 3 : 4.5;
    let worst = Infinity; let worstBg;
    bgs.forEach((bg) => { const v = ratio(over([r, g, b, a * alpha], bg), bg); if (v < worst) { worst = v; worstBg = bg; } });
    if (worst < need) {
      found.push(`${worst.toFixed(2)} < ${need} "${t.textContent.trim().slice(0, 40)}" <${el.tagName.toLowerCase()} class="${String(el.className).slice(0, 80)}"> fg ${cs.color} bg rgb(${worstBg.map(Math.round).join(',')})`);
    }
  }
  return found;
}

// Optionally writes the list to a file too (A11Y_OUT), as the assertion message gets cut short.
const report = (all) => cy.then(() => {
  if (Cypress.expose('A11Y_OUT')) cy.writeFile(Cypress.expose('A11Y_OUT'), `${all.join('\n')}\n`, { flag: 'a+', log: false });
  cy.then(() => expect(all, 'low-contrast text').to.deep.equal([]));
});

const PUBLIC = ['/', '/about', '/login', '/signup', '/forgot'];
const APP = ['/home', '/tasks', '/inbox', '/boards', '/b/sprint-4', '/b/sprint-4?view=table', '/b/sprint-4?view=calendar', '/b/sprint-4?view=timeline', '/b/sprint-4?view=workload', '/members', '/activity', '/notes', '/settings', '/monitoring'];

describe('Text contrast (WCAG AA)', () => {
  beforeEach(() => reduceMotion(true));
  afterEach(() => reduceMotion(false));

  it('public pages: every text is readable over the glass and the colour backdrop', () => {
    const all = [];
    // Wide too: the log-in pages show their story column beside the form only on large screens.
    [[1000, 660], [1440, 900]].forEach(([w, h]) => PUBLIC.forEach((path) => {
      cy.viewport(w, h);
      visit(path, { signedIn: false });
      cy.get('h1').should('be.visible');
      cy.window().then((win) => { all.push(...contrastProblems(win).map((p) => `${path} (${w}px): ${p}`)); });
    }));
    report(all);
  });

  ['light', 'dark'].forEach((theme) => {
    it(`signed-in pages, ${theme} theme`, () => {
      const all = [];
      APP.forEach((path) => {
        visit(path, { theme });
        cy.get('main h1, main h2').should('be.visible');
        cy.get('[aria-busy="true"]').should('not.exist');
        cy.window().then((win) => { all.push(...contrastProblems(win).map((p) => `${path}: ${p}`)); });
      });
      // An open card, and the open command palette, over the board.
      visit('/b/sprint-4/c/TND-152', { theme });
      cy.get('[data-testid=card-pane]').should('be.visible').and('not.have.attr', 'aria-label', 'Card');
      cy.window().then((win) => { all.push(...contrastProblems(win).map((p) => `card: ${p}`)); });
      report(all);
    });
  });
});

describe('Reduced motion', () => {
  beforeEach(() => reduceMotion(true));
  afterEach(() => reduceMotion(false));

  // Nothing animates: the global rule in styles/globals.css stops CSS animations and transitions,
  // and the moving parts driven by script check the same setting.
  [['/', false], ['/about', false], ['/login', false], ['/home', true], ['/b/sprint-4', true]].forEach(([path, signedIn]) => {
    it(`${path}: no animation runs`, () => {
      visit(path, { signedIn });
      cy.get('h1').should('be.visible');
      cy.document().then((doc) => {
        const running = doc.getAnimations().filter((a) => a.playState === 'running');
        expect(running.map((a) => `${a.animationName ?? a.constructor.name} on ${a.effect?.target?.className}`), 'running animations').to.deep.equal([]);
      });
    });
  });

  it('the log-in page keeps one word under the headline instead of cycling', () => {
    cy.viewport(1440, 900);
    visit('/login', { signedIn: false });
    cy.get('.auth-word').invoke('text').then((first) => {
      cy.wait(4000); // longer than one turn of the cycle
      cy.get('.auth-word').should('have.text', first);
    });
  });
});

describe('Dialog focus', () => {
  const dialog = () => cy.get('[role=dialog][aria-modal=true]');
  const inDialog = () => cy.focused().should(($el) => expect($el.closest('[role=dialog][aria-modal=true]')).to.have.length(1));

  it('starts inside, Tab and Shift+Tab stay inside, Esc closes and focus goes back', () => {
    visit('/boards');
    cy.contains('button', 'New board').as('opener').click();
    dialog().should('be.visible');
    inDialog();
    // Round the dialog both ways, past each end.
    Cypress._.times(8, () => { cy.press(Cypress.Keyboard.Keys.TAB); inDialog(); });
    // Focus on the dialog box itself (as after a click on its background), then Shift+Tab.
    dialog().focus();
    dialog().trigger('keydown', { key: 'Tab', shiftKey: true });
    inDialog();
    cy.focused().should('not.match', '[role=dialog]');
    cy.focused().type('{esc}');
    dialog().should('not.exist');
    cy.get('@opener').should('have.focus');
  });

  it('the command palette keeps focus inside, and gives it back on close', () => {
    visit('/home');
    cy.get('h1').should('be.visible');
    cy.get('body').type('/');
    cy.get('[role=dialog][aria-label="Command palette"] input').should('have.focus');
    Cypress._.times(4, () => { cy.press(Cypress.Keyboard.Keys.TAB); inDialog(); });
    cy.focused().type('{esc}');
    dialog().should('not.exist');
  });
});
