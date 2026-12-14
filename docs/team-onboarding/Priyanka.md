# Priyanka: frontend guide

You own the frontend: every page and component, boards and drag and drop, the search UI, the
frontend API layer, the mock backend and the browser tests. Your branch is
**`feature/frontend-priyanka`**.

Checked against the project on 2026-12-14. Items marked **verify** were not confirmed.

## 0. Before you start: wait for the baseline

The complete project is not on GitHub yet. Tirth first publishes it as one "baseline" pull request
and merges it into `main`. **Do not start until Tirth says the baseline is merged.**

- The **baseline** is the whole current project, put on `main` once by Tirth.
- **Your work** is the new changes you make afterwards, on your own branch, starting from that
  baseline.
- A **pull request** is how your branch is checked by CI and merged into `main` after Tirth's review.

Never try to recreate or commit parts of the project yourself before the baseline exists.

---

## 1. Project setup (Windows 11, PowerShell)

### Run once per machine

```powershell
node --version     # needs 22.12 or newer 22.x, or 24.x (CI uses 22.24.0). Cypress does not run on Node 20
npm --version
git --version
# If Node is missing: winget install OpenJS.NodeJS.LTS   (then check the version again)
# If Git is missing:  winget install --id Git.Git -e
```

### Run once, after the baseline is merged

```powershell
cd $HOME\Documents          # or any folder you like; not inside OneDrive if you can avoid it
git clone https://github.com/Tirthvaghela/SyncSpace.git
cd SyncSpace
npm --prefix client ci
npm --prefix server ci      # needed for the backend tests and the real-API browser tests
Copy-Item client/.env.example client/.env
Copy-Item server/.env.example server/.env
```

If you cloned the repository before the baseline, make a **new** clone in a new folder rather than
reusing the old one.

`client/.env` needs no changes: `npm run dev` uses the mock backend by default, and the template's
`VITE_API_URL` and `VITE_SOCKET_URL` are what `npm run build` needs. Everything in `client/.env` is
public in the browser, so never put a secret there.

`server/.env` matters only if you run the real API (section 1.3). Its secrets are explained there.

### Every working session

```powershell
cd client
npm run dev
```

Open <http://localhost:5173>. In mock mode you start signed in as Mimansa. Other accounts are
`tirth@`, `priyanka@`, `aadarsh@` and `manish@team3.dev`, with the shared demo password
`syncspace-demo`. "Reset mock data" in the developer panel (bottom left) restores the seed data.

### Tests and builds

```powershell
# All browser tests against the mock backend; keep `npm run dev` running in another terminal
cd client
npm run test:e2e -- --browser edge

# One spec
npx cypress run --spec ../tests/e2e/boardViews.cy.js

# The Cypress app, to watch a test
npm run test:e2e:open

# Production build (the real API URLs come from client/.env)
npm run build

# Demo build on mock data (never deploy it)
npm run build:mock
```

The full Cypress suite takes about 20 minutes (34 spec files). CI runs it on every pull request.

### 1.3 Optional: the app against the real API

1. In `server/.env` set `NODE_ENV=development`, `CLIENT_URL=http://localhost:5173`, a
   `JWT_ACCESS_SECRET` you generate yourself:
   `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`, and a
   `MONGODB_URI` for a development database. Ask Tirth privately for a development database user;
   never use production, and never paste it in a group chat or commit it.
2. In `client/.env`, uncomment `VITE_USE_MOCKS=false`.
3. Terminal 1: `cd server; npm run dev`. Check `Invoke-RestMethod http://localhost:5000/api/health`.
4. Terminal 2: `cd client; npm run dev`.
5. Emails are not sent; read them at <http://localhost:5000/api/dev/emails>.

Or run the real-API browser tests, which need no secrets: `node tests/e2e-real/run.mjs` from the
project root (ports 5055, 5056 and 5174 must be free).

---

## 2. GitHub setup

### Run once

```powershell
git config --global user.name "Priyanka Awachar"
git config --global user.email "<the email on your GitHub account>"
git config --global pull.ff only
```

Authenticate: the first `git push` opens a browser window (Git Credential Manager, part of Git for
Windows); sign in to GitHub there. Or install the GitHub CLI (`winget install --id GitHub.cli -e`)
and run `gh auth login`.

Check access (you are already a collaborator with write access):

```powershell
git ls-remote https://github.com/Tirthvaghela/SyncSpace.git     # lists branches without error
```

### Create your branch (once, after the baseline is merged)

```powershell
git switch main
git pull
git switch -c feature/frontend-priyanka
git push -u origin feature/frontend-priyanka
git ls-remote --heads origin feature/frontend-priyanka      # shows your branch on GitHub
```

### Each piece of work

```powershell
git branch --show-current          # must say feature/frontend-priyanka before you edit anything
git status --short                 # what changed

# Stage only your files, by name or folder; never `git add .` or `git add -A`
git add client/src/features/boards/FilterBar.jsx tests/e2e/boardViews.cy.js
git add -p client/src/features/home/HomePage.jsx     # pick parts of a file, if needed

git diff --cached                  # review exactly what will be committed
git diff --cached --name-only      # no .env, no dist/, no node_modules/

git commit -m "fix: keep the filter bar on one line on tablets"
git push
```

Bring in others' merged work regularly (merge, never rebase):

```powershell
git fetch origin
git merge origin/main
```

If Git reports a conflict in a file you don't own, run `git merge --abort` and tell its owner and
Tirth.

### Pull requests

When a piece of work is ready: GitHub → **Compare & pull request**, base **`main`**, compare
**`feature/frontend-priyanka`**. Describe what changed, which tests you ran and their results, and
anything another member must do. CI runs automatically; Tirth reviews and merges. Don't merge it
yourself, and don't open pull requests on others' behalf.

---

## 3. What you own

| Area | Files |
| --- | --- |
| App shell, routing, guards | `client/src/app/*`, `client/src/features/shell/*`, `client/src/features/system/*` |
| Pages and features | `client/src/features/*` (activity, auth, boards, cards, comments, home, landing, members, monitoring, notes, notifications, onboarding, settings, tasks) |
| Shared UI | `client/src/components/*` (UI kit, focus trap, `Can`, announcer, backdrop) |
| State | `client/src/stores/*` except `presenceStore.js` |
| Helpers | `client/src/lib/*` |
| Frontend API layer | `client/src/services/api/*`, `client/src/services/realtime/mutations.js` (offline queue of edits), `client/src/services/{idle,session}.js` |
| Mock backend | `client/src/mocks/*` |
| Styles | `client/src/styles/*` (`tokens.css` is the design system) |
| Build config | `client/.env.example` (names and public defaults only), `client/vite.config.js`, `client/buildConfig.js`, `client/cypress.config.js`, `client/index.html` |
| Browser tests (mock) | `tests/e2e/*` |

**Ask the owner first** before changing:
- `client/src/services/socket/*`, `client/src/services/realtime/{connection,presence,noteSession}.js`
  and `client/src/stores/presenceStore.js`: Aadarsh (real-time client).
- `client/package.json` and `client/package-lock.json`: any new or upgraded dependency needs
  Tirth's approval.
- Anything under `server/`, `infra/`, `.github/`, `render.yaml` and `docs/`.

## 4. Your tasks

1. **Check the baseline on your machine.** Install, run `npm run build`, `npm run build:mock` and the
   full mock Cypress suite. Report the result (section 6).
2. **Review the recent frontend work.** It was added after the last reviews recorded in
   `docs/reviews.md`. For each item, read the code, try it in the browser, and report "confirmed"
   or the issues you find.
   - Keyboard shortcuts (`?`, `/`, `g` then a letter, `n`): `features/shell/shortcuts.js`,
     `ShortcutsDialog.jsx`, `AppShell.jsx`, `CommandPalette.jsx`, `stores/uiStore.js`.
   - "Get started" tips on Home (`features/home/GettingStarted.jsx`), and the empty states with a
     next step on Activity, Members, Notes, Inbox and My Tasks.
   - Each board remembers its view and filters (`lib/boardView.js`, `features/boards/BoardPage.jsx`).
   - Accessibility changes:
     - the light theme's `--muted` is darker (`#5A6382` → `#4B5373`, `styles/tokens.css`), which
       is a design-token change;
     - darker accent words and labels on the public pages;
     - the dialog focus trap (`useFocusTrap` in `components/ui/index.jsx`), which now also covers
       rich-text editors;
     - `tests/e2e/accessibility.cy.js`.
   - Comment formatting and reactions: `features/comments/{CommentText,Reactions,Comments}.jsx`,
     `lib/reactions.js`.
   - Saved views menu (`features/boards/SavedViews.jsx`, `FilterBar.jsx`), Workload tab
     (`WorkloadView.jsx`), and the overdue count per board on Home (`features/home/HomePage.jsx`).
   - Who's viewing a card (`features/cards/CardViewers.jsx`): you review the UI; Aadarsh reviews
     its use of presence.
3. **About page roles.** `features/landing/AboutPage.jsx` says "3 roles", and
   `tests/e2e/landing.cy.js` expects "4 roles". Tirth decides the wording; then you change the page
   or the test, on your branch.
4. **Slow-run timeouts in `tests/e2e/boardViews.cy.js`.** Two of its tests timed out during one slow
   full run (the file took 43 s instead of 25 s) and passed twice when run alone. Check whether
   they wait for the page correctly on a slower machine (**verify**; it may just be machine load).
5. **Mock backend parity.** When Tirth changes an API contract, update `client/src/mocks` to match,
   on your branch, after his pull request (he tells you what changed).
6. **Review, not implement:** the WebSocket-only transport change in `services/socket/socket.js`
   (Aadarsh implements it); review its effect on the UI.

## 5. Tests you must run before every pull request

- `npm run build` in `client/` (must succeed).
- The Cypress specs for what you changed, and the full mock suite before a larger pull request.
- If you touched `client/src/services/api` or `client/src/mocks`: also `node tests/e2e-real/run.mjs`.

Expected outcome: the build succeeds, every spec you ran passes, and the console shows no errors
(every spec fails on console errors and warnings).

## 6. What to report

To Tirth, after each task: what you checked or changed, the files, the tests you ran with their
counts (for example "boardViews.cy.js 8/8"), anything that failed, and anything another member
must do. For reviews: "confirmed", or each issue with the file and what happens.

## 7. Dependencies on others

- **Tirth**: the baseline before anything; API contract changes you mirror in the mocks; the About
  wording; approval for any dependency change.
- **Aadarsh**: socket and presence changes your UI uses.
- **Manish**: CI must be green for your pull requests to show a meaningful result.

## 8. Rules

- Never push to `main`; always a pull request from `feature/frontend-priyanka`.
- Don't edit files owned by others without asking first.
- Never commit `.env` files, secrets, tokens, `AUDIT.md`, or `node_modules`, `dist`, `coverage`.
- No `git push --force`, `git reset --hard`, `git clean`, `git checkout -- .`, `git restore .`, or
  rebasing a pushed branch. If you think you need one, ask Tirth.
- Keep commits small and focused (`type: summary`). Stage by name and review with `git diff --cached`.
- Report conflicts; don't resolve someone else's work without their permission.
- JavaScript only; API calls only in `client/src/services`.
