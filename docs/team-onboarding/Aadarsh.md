# Aadarsh: real-time guide

You own real-time: the Socket.io server, board events, presence, live notes (server side and the
real-time client), the real-time tests and the load test. Your branch is
**`feature/realtime-aadarsh`**.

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
node --version     # 22.12 or newer 22.x, or 24.x (CI uses 22.24.0)
npm --version
git --version
# If Node is missing: winget install OpenJS.NodeJS.LTS
# If Git is missing:  winget install --id Git.Git -e
```

### Run once, after the baseline is merged

```powershell
cd $HOME\Documents
git clone https://github.com/Tirthvaghela/SyncSpace.git
cd SyncSpace
npm --prefix server ci
npm --prefix client ci
Copy-Item server/.env.example server/.env
Copy-Item client/.env.example client/.env
notepad server/.env
```

If you cloned before the baseline, make a **new** clone in a new folder.

In `server/.env` set:
- `NODE_ENV=development`
- `CLIENT_URL=http://localhost:5173`
- `JWT_ACCESS_SECRET`: generate your own with
  `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`
- `MONGODB_URI`: a development database only. Use a local MongoDB, or ask Tirth privately for a
  development database user. Never production, and never in a chat, issue or commit.

Leave `RESEND_API_KEY`, `EMAIL_FROM`, `CLOUDINARY_*` and `REDIS_URL` empty: without Redis the server
runs as one instance with everything in memory, which is the normal local setup. The full table is
in README.md, "Set up the environment".

### Every working session

```powershell
# Terminal 1: API and Socket.io on http://localhost:5000
cd server
npm run dev

# Terminal 2: the app against the REAL API (uncomment VITE_USE_MOCKS=false in client/.env first)
cd client
npm run dev

# Check the API
Invoke-RestMethod http://localhost:5000/api/health
```

Open the app in two different browsers (or one normal and one private window), sign up two accounts,
and watch presence, board events and live notes move between them. Emails (verification links) are
not sent; read them at <http://localhost:5000/api/dev/emails>.

### Tests

These need no `.env` and no database: they start an in-memory MongoDB. The first run downloads a
MongoDB binary into your user cache, so it needs internet once.

```powershell
cd server
npm test -- tests/realtime                    # all real-time tests (26 files)
npm test -- tests/realtime/presence.test.js   # one file
npm test -- tests/api/notes.test.js tests/api/noteDocs.test.js
npm test                                      # everything (about 10 minutes); before a larger pull request

# From the project root: real-time latency with 50 people (in-memory database, nothing external)
node tests/load/realtimeLatency.mjs
# Other sizes (PowerShell sets the variables for this window):
$env:USERS=50; $env:DURATION_S=120; $env:EDITS_PER_S=20; $env:EDITORS=10; node tests/load/realtimeLatency.mjs --out result.json
Remove-Item Env:USERS, Env:DURATION_S, Env:EDITS_PER_S, Env:EDITORS
# result.json is a local output file: don't commit it (delete it, or attach it to the pull request)

# Browser tests against the real API, including live notes (from the project root; ports 5055, 5056, 5174 free)
node tests/e2e-real/run.mjs
```

---

## 2. GitHub setup

### Run once

```powershell
git config --global user.name "Aadarsh Tripathi"
git config --global user.email "<the email on your GitHub account>"
git config --global pull.ff only
git ls-remote https://github.com/Tirthvaghela/SyncSpace.git     # lists branches: your access works
```

Authenticate: the first `git push` opens a browser sign-in (Git Credential Manager), or use the
GitHub CLI (`winget install --id GitHub.cli -e`, then `gh auth login`). You are already a
collaborator with write access.

### Create your branch (once, after the baseline is merged)

```powershell
git switch main
git pull
git switch -c feature/realtime-aadarsh
git push -u origin feature/realtime-aadarsh
git ls-remote --heads origin feature/realtime-aadarsh
```

### Each piece of work

```powershell
git branch --show-current          # must say feature/realtime-aadarsh
git status --short
git add server/src/realtime/presence.js server/tests/realtime/presence.test.js   # by name only
git diff --cached                  # review exactly what is staged
git commit -m "feat: share presence between instances through Redis"
git push
```

Bring in others' merged work with `git fetch origin` and `git merge origin/main` (never rebase a
pushed branch). On a conflict in a file you don't own: `git merge --abort`, then tell the owner and
Tirth.

### Pull requests

GitHub → **Compare & pull request**, base **`main`**, compare **`feature/realtime-aadarsh`**. Say
what changed, the tests you ran with their results, and what others must do. CI runs; Tirth
reviews and merges.

---

## 3. What you own

| Area | Files |
| --- | --- |
| Socket.io server | `server/src/realtime/*`: `io.js`, `auth.js`, `rooms.js`, `publish.js`, `presence.js`, `notes.js`, `membership.js`, `revoke.js`, `registry.js`, `idleSweep.js`, `qrLogin.js`, `redisAdapter.js` |
| Live notes, server side | `server/src/services/noteDocs.js`, `services/noteService.js`, `controllers/noteController.js`, `routes/noteRoutes.js`, `validators/note.js` |
| Real-time client | `client/src/services/socket/*`, `client/src/services/realtime/{connection,presence,noteSession}.js`, `client/src/stores/presenceStore.js` |
| Tests | `server/tests/realtime/*`, `server/tests/api/{notes,noteDocs}.test.js`, `tests/load/*` |

**Shared, needs the other owner's review:**
- `redisAdapter.js`: Manish reviews (adapter and connection decisions are joint).
- `server/src/config/redis.js` is Manish's file.

**Ask the owner first** before changing:
- the services that publish events (`cardService.js`, `commentService.js` and others): Tirth;
- the `Note`, `NoteUpdate` and `NoteSnapshot` models: Mimansa;
- the notes UI in `client/src/features/notes`: Priyanka;
- `infra/`, `.github/`, `render.yaml`: Manish;
- any dependency change: Tirth's approval.

## 4. Your tasks

1. **Check the baseline on your machine**: `npm test -- tests/realtime`, the notes tests, the load
   test (target: 300 ms, see `tests/load/README.md`), and a two-browser manual check. Report the
   results.
2. **Review recent work that uses real-time** (added after `docs/reviews.md`):
   - reactions on comments, which are sent as `comment:updated` with the board version
     (`reactToComment` in `server/src/services/commentService.js`, and
     `server/tests/realtime/commentEvents.test.js`);
   - "who's viewing" in the card pane, which reads presence entries per card
     (`client/src/features/cards/CardViewers.jsx`; Priyanka reviews its UI).
3. **Unsteady presence test.** `presence.test.js`, "tabs › one person's tabs are separate entries,
   and closing one says only that tab has left", failed once during a full run on a busy machine
   (an event arrived in a different order) and passed 3 times out of 3 alone. Find out whether the
   test or the code depends on timing (**verify**).
4. **Redis phase C: multi-instance real-time** (`docs/redis-plan.md`; decisions 3 and 4, approved
   2026-12-04):
   - presence shared between instances (a key per tab with an expiry, and an atomic sweep);
   - live notes across instances (MongoDB as the source of truth, with catch-up, and
     deletion/revocation messages backed by a periodic re-check);
   - `fetchSockets()` wherever code scans local sockets today (`io.js`, `membership.js`, `notes.js`,
     `publish.js`, `revoke.js`, `idleSweep.js`, `qrLogin.js` use the server's socket lists: check
     each).
   - **Your decision first:** the access re-check interval for live notes (60 s proposed). Confirm or
     change it, and tell Tirth so it is recorded.
5. **WebSocket-only transport** (decision 6, approved): neither `client/src/services/socket/socket.js`
   nor `server/src/realtime/io.js` sets `transports` today, so long polling is still allowed. You
   implement it on both sides; Priyanka reviews the client effect; Manish confirms Nginx and Render.
   Nginx already forwards WebSocket upgrades.
6. **Redis phase E: multi-instance tests** (`docs/redis-plan.md`, section E): two API instances on one
   real Redis. They need a Redis in CI, which Manish adds first.
7. **Redis phase F: load check** with `tests/load/realtimeLatency.mjs` against two instances behind a
   load balancer, still meeting the 300 ms target.
8. **Open decision to close.** README.md lists "Shape of a refused `board:join`" as open; the server
   already answers `{ error: { status, message } }` (`server/src/realtime/rooms.js`). Confirm this is
   final and tell Tirth, who updates the README.

## 5. Tests you must run before every pull request

- `npm test -- tests/realtime` and the tests for any file you changed.
- The full backend suite (`npm test`) before a larger pull request.
- Anything touching notes or the real-time client: also `node tests/e2e-real/run.mjs`.
- Anything touching delivery speed: `node tests/load/realtimeLatency.mjs`.

Expected outcome: every test you ran passes, the load test stays under the 300 ms target, and the
single-instance behaviour (no `REDIS_URL`) is unchanged.

## 6. What to report

To Tirth after each task: what changed, the files, the tests you ran with their counts, load-test
percentiles if relevant, decisions you made (like the re-check interval), and what Priyanka, Manish
or Mimansa must do next.

## 7. Dependencies on others

- **Tirth**: the baseline; changes to the services that publish events; dependency approvals.
- **Manish**: a Redis service in CI before phase E tests can run in CI; Nginx and Render for
  WebSocket-only transport.
- **Mimansa**: any change to the note models or their indexes.
- **Priyanka**: UI that shows presence and live notes; her review of client-side changes.

## 8. Rules

- Never push to `main`; always a pull request from `feature/realtime-aadarsh`.
- Don't edit others' files without asking first.
- Never commit `.env` files, secrets, Redis URLs with passwords, `AUDIT.md`, or `node_modules`.
- No `git push --force`, `git reset --hard`, `git clean`, `git checkout -- .`, `git restore .`, or
  rebasing a pushed branch.
- Small, focused commits (`type: summary`); stage by name and review with `git diff --cached`.
- Report conflicts; never resolve someone else's work without their permission.
- Tests never connect to a real Redis unless the test is written for it: the setup blanks `REDIS_URL`.
