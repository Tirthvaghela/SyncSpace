# Mimansa: database guide

You own the database: the Mongoose models and their indexes, the search schema and the index jobs,
the test database setup, and database test coverage. Your branch is **`feature/database-mimansa`**.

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
node --version     # 22.12 or newer 22.x, or 24.x (CI uses 22.24.0); the server alone runs on 20.19+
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
- `MONGODB_URI`: your **development** database. Use a local MongoDB, or ask Tirth privately for a
  development database user. Never production, never in a chat or commit.

Leave Resend, Cloudinary and Redis empty. The full table is in README.md, "Set up the environment".

### Every working session

```powershell
# Terminal 1: API on http://localhost:5000 (connects to MONGODB_URI)
cd server
npm run dev
Invoke-RestMethod http://localhost:5000/api/health/ready     # "ready" means the database is reachable

# Terminal 2, optional: the app against the real API (uncomment VITE_USE_MOCKS=false in client/.env)
cd client
npm run dev
```

### Tests

They need no `.env` and no database of yours: each run starts an in-memory MongoDB (standalone, and
a replica set for the `*Transactions` files). The first run downloads a MongoDB binary into your
user cache, so it needs internet once.

```powershell
cd server
npm test -- tests/models tests/config/database.test.js      # models and database configuration
npm test -- tests/api/search.test.js tests/api/noteSearch.test.js tests/api/searchSupport.test.js tests/api/searchTransactions.test.js
npm test -- Transactions                                    # every transaction (replica set) test
npm run test:coverage                                       # everything, with a report in server/coverage/ (about 10 minutes)
```

`server/coverage/` is ignored by Git; never commit it.

### Search indexes (read-only first)

`server/src/jobs/createSearchIndexes.js` creates only the approved search indexes that are missing.
On your own development database:

```powershell
cd server
node src/jobs/createSearchIndexes.js --dry-run      # lists what it would create; writes nothing
```

`--write` creates only the missing ones. It reads `MONGODB_URI` from `server/.env`, and prints the
database name and index names only. Per its header comment, run it on your own copy first; on a
shared development database or anywhere beyond, only with your agreement as database owner, and for
production also Manish's. Never point it at staging or production yourself: that run is done with
Manish (`docs/deployment.md`).

---

## 2. GitHub setup

### Run once

```powershell
git config --global user.name "Mimansa Narendra Patle"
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
git switch -c feature/database-mimansa
git push -u origin feature/database-mimansa
git ls-remote --heads origin feature/database-mimansa
```

### Each piece of work

```powershell
git branch --show-current          # must say feature/database-mimansa
git status --short
git add server/src/models/Card.js server/tests/models/boards.test.js   # by name only
git diff --cached                  # review exactly what is staged
git commit -m "test: cover the saved view indexes"
git push
```

Bring in others' merged work with `git fetch origin` and `git merge origin/main` (never rebase a
pushed branch). On a conflict in a file you don't own: `git merge --abort`, then tell the owner and
Tirth.

### Pull requests

GitHub → **Compare & pull request**, base **`main`**, compare **`feature/database-mimansa`**. Say
what changed, the tests you ran with their results, and what others must do. CI runs; Tirth
reviews and merges.

---

## 3. What you own

| Area | Files |
| --- | --- |
| Models and indexes | `server/src/models/*` (all 23 models, `constants.js`, `index.js`, `oneTimeToken.js`) |
| Database connection | `server/src/config/database.js` |
| Search schema and index jobs | `server/src/jobs/{searchIndexes,createSearchIndexes,backfillSearchFields,runBackfillSearch}.js` |
| Test database | `server/tests/setup/database.js` |
| Tests | `server/tests/models/*`, `server/tests/config/database.test.js` |
| Decisions | indexes, `autoIndex` in production, data lifecycles (with the owners of the code), restores from backup |

`server/src/models/constants.js` also holds limits and lists that Tirth's services use (for example
`MAX_COMMENTS_PER_CARD`, `REACTIONS`, `BOARD_VIEWS`). Tell Tirth before changing any of them.

**Ask the owner first** before changing:
- services, routes, validators and API tests: Tirth (`server/tests/api` is his, including the
  search API tests);
- `server/src/realtime/*` and `noteDocs.js`: Aadarsh;
- `infra/`, `.github/`, `render.yaml`: Manish;
- any dependency change, including `mongodb-memory-server`: Tirth's approval.

## 4. Your tasks

1. **Check the baseline on your machine**: the model, database and search tests above, and
   `npm run test:coverage`. Report the counts.
2. **Review the recent model changes** (added after `docs/reviews.md`):
   - `server/src/models/BoardView.js`: saved board views. Unique `clientId`; indexes
     `{ board, shared, createdAt }` and `{ board, owner, createdAt }`; limits of 20 personal views
     per person per board and 30 shared per board (`constants.js`). See
     `server/src/services/boardViewService.js` for the queries.
   - `server/src/models/Comment.js`: the new `reactions` array (`{ emoji, user }`, emoji from
     `REACTIONS`), changed with `$addToSet`/`$pull` in `commentService.js` (`reactToComment`).
   - `GET /api/boards` now also reads each card's `dueDate` to count overdue cards
     (`listBoards` in `boardService.js`). `Card` already has a `{ board: 1, dueDate: 1 }` index; check
     whether the query uses it efficiently.

   Report "confirmed" or each issue with the file.
3. **Decide `autoIndex` in production.** `docs/deployment.md` says this is still your decision:
   Mongoose builds declared indexes when the server starts. Decide whether production keeps that or
   relies on the index job, and tell Manish and Tirth.
4. **Search indexes on staging and production.** When Manish has staging (after Tirth approves the
   cost), review the `--dry-run` output with him and give your agreement before he runs `--write`
   (`docs/deployment.md`). Not before.
5. **Test-only dependency advisory.** `npm audit` in `server/` (2026-12-14) reports 3 critical
   advisories in an old MongoDB driver (7.5.0) bundled inside `mongodb-memory-server`, used only by
   tests. The production driver (7.9.1) is not affected. Find out whether a newer
   `mongodb-memory-server` brings a fixed driver and still runs the test suite (**verify**), and
   propose it to Tirth. Don't install it without his approval.
6. **Database test coverage.** From the coverage report, list models and index rules with no direct
   test (`server/tests/models` has 3 files for 23 models; much is covered through the API tests).
   Propose the missing tests to Tirth, then write the ones he agrees to, in `server/tests/models`.

## 5. Tests you must run before every pull request

- `npm test -- tests/models tests/config/database.test.js`.
- The API tests that use the model you changed (for example `npm test -- tests/api/boardViews.test.js`
  after a `BoardView` change).
- The transaction tests if your change affects writes: `npm test -- Transactions`.
- The full suite (`npm test`) before a larger pull request.

Expected outcome: every test you ran passes, and no existing index is removed or renamed without an
agreed migration.

## 6. What to report

To Tirth after each task: what you reviewed or changed, the files, the tests with their counts,
decisions you made (`autoIndex`, index approvals), and what Manish or Tirth must do next.

## 7. Dependencies on others

- **Tirth**: the baseline; service changes that use your models; approval for dependency changes and
  new tests.
- **Manish**: staging, before any index run outside development.
- **Aadarsh**: the note models, when live notes change.

## 8. Rules

- Never push to `main`; always a pull request from `feature/database-mimansa`.
- Don't edit others' files without asking first.
- Never commit `.env` files, connection strings, database dumps, `coverage/`, or `AUDIT.md`.
- Never run anything that writes to a staging or production database from your machine.
- No `git push --force`, `git reset --hard`, `git clean`, `git checkout -- .`, `git restore .`, or
  rebasing a pushed branch.
- Small, focused commits (`type: summary`); stage by name and review with `git diff --cached`.
- Report conflicts; never resolve someone else's work without their permission.
