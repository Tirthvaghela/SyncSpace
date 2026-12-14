# Tirth: project owner guide

You own the backend APIs, authentication, search API, email, file attachments, integration,
code review and releases, and everything not clearly owned by someone else. You also publish the
baseline that everyone else's work starts from.

Checked against the project on 2026-12-14. Items marked **verify** were not confirmed.

---

## 1. Publishing the baseline (do this first, once)

The complete project exists only in your working copy (`SyncSpace` folder, currently on the local
branch `feature/redis-phase-b`). GitHub's `main` holds an early version. The other four cannot
start until the complete project is on `main`.

**What the working copy contains (checked 2026-12-14):**
- 492 changed files: 239 staged new files, 119 staged new files with later edits, 7 staged
  deletions (the unused first-setup files in `client/src/layouts`, `pages`, `routes`,
  `services/apiClient.js`, `styles/global.css`), 10 staged edits, 11 staged edits with later
  edits, and 106 untracked files. All 106 untracked files are project code under `client/`,
  `server/` and `tests/`.
- 130 files have a **staged copy that is older than the file on disk**. The baseline must be the
  files as they are on disk (that is what the tests were run against), so stage everything again.
- Ignored and never committed: `server/.env`, `client/.env`, `AUDIT.md` (`.gitignore`), and two
  personal files excluded only on your machine through `.git/info/exclude`. That exclude file is
  not shared, so never move those two files into a folder someone else will commit from, and never
  use `git add -f`.
- No file to be committed contains a real credential: the only connection strings with passwords
  are made-up ones in server tests (`*.example`, `127.0.0.1:1`, `cache.internal`).
- GitHub's `main` (`24e4c07`) contains exactly what your current branch is based on (`005f156`) plus
  a merge commit, so a branch from here merges into `main` without conflicts.

### 1.1 Decide one thing before merging: the Deploy workflow

When the baseline reaches `main`, two workflows run for the first time:
- **CI** (`.github/workflows/ci.yml`): backend tests, client build, Cypress, Docker images.
- **Deploy** (`deploy.yml`): starts after CI passes on `main`. No Render deploy hooks are
  configured (the repository has no Actions secrets), so it stops at "Deploy hooks are not
  configured for this environment" and **nothing is deployed**. It does show as a failed run, and
  GitHub creates an empty `staging` environment because the job names one.

Choose one, with Manish:
- leave it, and expect that failed run until Render is set up; or
- disable the "Deploy" workflow first (GitHub → Actions → Deploy → "…" → Disable workflow) and
  enable it when Render is ready.

### 1.2 Commands (PowerShell, in the project folder)

```powershell
# 1. Where you are, and a record of the current state
git branch --show-current
git status --short | Measure-Object -Line

# 2. A new branch for the baseline; your staged and unstaged work comes along unchanged
git switch -c chore/project-baseline

# 3. Stage the complete working copy (ignored files stay out)
git add -A

# 4. Check: nothing secret or local-only is staged. Expect NO output from this line:
git diff --cached --name-only | Select-String -Pattern '(^|/)\.env$|\.env\.local|AUDIT|\.pdf$|node_modules/|(^|/)dist/|coverage/'

# 5. Check: only the two templates among env files
git diff --cached --name-only | Select-String -Pattern '\.env'      # expect client/.env.example and server/.env.example only

# 6. Review the size and the list
git diff --cached --stat | Select-Object -Last 1
git diff --cached --name-status | more

# 7. Commit and push the branch (not main)
git commit -m "feat: complete SyncSpace baseline (frontend, backend, real-time, database, DevOps)"
git push -u origin chore/project-baseline
git ls-remote --heads origin chore/project-baseline
```

If step 4 prints anything, stop: unstage that one file with `git restore --staged <path>` and
check `.gitignore` before going on.

### 1.3 Pull request and merge

1. On GitHub: **Compare & pull request**, base `main`, compare `chore/project-baseline`.
   Title: `feat: complete SyncSpace baseline`. In the description, list what the baseline
   contains (README "Development Status") and that it is the starting point for every branch.
2. CI runs on the pull request (it runs on every PR). Deploy does **not** run for a PR.
3. If a CI job fails, it is most likely an environment difference (CI has never run). Ask Manish
   to look at infrastructure failures; fix code failures yourself on the same branch.
4. Merge with **Create a merge commit**. Do not delete the branch until the team has cloned.
5. Tell the team: "The baseline is on `main`. Clone fresh and follow your guide."

### 1.4 Right after the merge: protect `main`

GitHub → Settings → Branches → Add branch protection rule (or a ruleset) for `main`:
- Require a pull request before merging (1 approval; you as reviewer).
- Require status checks to pass: the CI jobs `Backend tests`, `Client production build`,
  `Cypress (mock backend)`, `Docker images and production startup` (**verify** the exact check
  names after the first CI run; they appear in the list only once they have run).
- Block force pushes and deletions.
- Optionally "Do not allow bypassing", so the rule applies to you too.

Old branches: `chore/backend-testing` (on GitHub, already merged in PR #1), and the local
`feature/frontend-core` and `feature/redis-phase-b` (same old commit). They hold nothing that is not
in the baseline. Leave them, or delete them later once you have checked; nobody should branch from
them.

---

## 2. Your setup (for a second machine, or to check a fresh clone)

### Run once per machine

```powershell
node --version      # 22.12 or newer 22.x, or 24.x (CI uses 22.24.0); the server alone runs on 20.19+
npm --version
git --version
gh --version        # GitHub CLI, optional but useful

# If Node is missing: winget install OpenJS.NodeJS.LTS   (then check the version above)
# If Git is missing:  winget install --id Git.Git -e
git config --global user.name "Tirth Vaghela"
git config --global user.email "<the email on your GitHub account>"
gh auth login        # or sign in through the browser window Git opens on the first push
git ls-remote https://github.com/Tirthvaghela/SyncSpace.git   # lists branches: access works

git clone https://github.com/Tirthvaghela/SyncSpace.git
cd SyncSpace
npm --prefix server ci
npm --prefix client ci
Copy-Item server/.env.example server/.env
Copy-Item client/.env.example client/.env
notepad server/.env
```

In `server/.env` set at least `NODE_ENV=development`, `CLIENT_URL=http://localhost:5173`,
`MONGODB_URI` (a development database, never production) and `JWT_ACCESS_SECRET` (generate:
`node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`). Leave Resend,
Cloudinary and Redis empty for local work. The full table is in README.md, "Set up the
environment".

### Every working session

```powershell
# Terminal 1: API on http://localhost:5000
cd server
npm run dev

# Terminal 2: app on http://localhost:5173 (mock backend unless client/.env has VITE_USE_MOCKS=false)
cd client
npm run dev

# Check
Invoke-RestMethod http://localhost:5000/api/health
```

### Tests and builds

```powershell
cd server; npm test                                  # all backend tests (about 10 minutes, no secrets needed)
cd server; npm test -- tests/api/boards.test.js      # one file
cd client; npm run build                             # production build (needs VITE_API_URL and VITE_SOCKET_URL, in client/.env)
cd client; npm run test:e2e -- --browser edge        # all Cypress specs, with `npm run dev` running
cd client; npx cypress run --spec ../tests/e2e/collaboration.cy.js   # one spec
node tests/e2e-real/run.mjs                          # browser tests against the real API (from the project root; ports 5055, 5056, 5174 free)
```

---

## 3. Your branch and daily Git flow

After the baseline is merged:

```powershell
git switch main
git pull --ff-only
git switch -c feature/backend-tirth
git push -u origin feature/backend-tirth
git ls-remote --heads origin feature/backend-tirth
```

Each change:

```powershell
git branch --show-current                 # must say feature/backend-tirth
git status --short
git add server/src/services/searchService.js server/tests/api/search.test.js   # by name
git diff --cached                         # review exactly what is staged
git commit -m "fix: keep search results in board order"
git push
```

Bring in others' merged work: `git fetch origin` then `git merge origin/main`. Open pull requests to
`main` on GitHub; you review and merge the others' pull requests.

---

## 4. What you own

| Area | Files |
| --- | --- |
| API layer | `server/src/app.js`, `server.js`, `lifecycle.js`, `server/src/routes/*` (all), `controllers/*` except `noteController.js` |
| Business logic | `server/src/services/*` except `noteDocs.js`, `noteService.js`, `monitoringService.js`, `errorReporter.js` |
| Authentication and accounts | `server/src/services/auth/*`, `config/auth.js`, `middleware/{requireAuth,requireVerified,requireTrustedOrigin,authRateLimits,rateLimiter,errorHandler,notFoundHandler}.js` |
| Validation | `server/src/validators/*` except `note.js` |
| Email | `server/src/services/email/*`, `notificationEmail.js` |
| Search API | `services/searchService.js`, `controllers/searchController.js`, `routes/searchRoutes.js`, `validators/search.js`, `utils/{searchCursor,searchSnippet}.js` |
| Attachments | `services/{attachmentService,cloudinary,fileContent}.js`, `config/cloudinary.js` |
| Jobs | `server/src/jobs/{dueReminderScheduler,unverifiedAccountCleanup,attachmentCleanup}.js`, `config/reminders.js` |
| Config | `server/src/config/env.js` |
| Tests | `server/tests/api/*` except `monitoring`, `readiness` (Manish) and `notes`, `noteDocs` (Aadarsh), `server/tests/jobs/*`, `server/tests/services/*`, `server/tests/config/env.test.js`, `server/tests/server/{lifecycle,startupConfig}.test.js`, `server/tests/external/*`, `server/tests/scratch/*`, `tests/e2e-real/*` |
| Project documents | `README.md`, `CLAUDE.md`, `docs/reviews.md`, `docs/team-onboarding/*`, `.gitignore`, `.gitattributes` |
| Dependencies | approving any change to `server/package.json`, `client/package.json` and the lockfiles |

**Ask first** before changing: `server/src/models/*` (Mimansa), `server/src/realtime/*` and
`noteDocs.js` (Aadarsh), `client/src/*` (Priyanka), `infra/`, `.github/`, `render.yaml` (Manish).
When you change an API contract, the mock backend (`client/src/mocks`) must match; agree with
Priyanka who makes the mock change (normally her, in her branch, after your PR).

---

## 5. Remaining work for the project owner

Found by reading the code and documents on 2026-12-14. Nothing here is assigned to anyone else.

### 5.1 GitHub and release

1. **Publish the baseline** (section 1).
2. **Deploy workflow decision** before the merge (section 1.1).
3. **Protect `main`** right after (section 1.4).
4. **Review and merge** the team's pull requests in dependency order (README.md, section 3).

### 5.2 Documentation that is out of date (your files)

5. `README.md`, "Development Status": says calendar, timeline, monitoring, landing and About are
   "not built yet"; all five are built now. AI summaries are a disabled button
   (`BoardPage.jsx`), and `/integrations` redirects to Home.
6. `README.md`, environment section: says `TRUST_PROXY` is "Not in `server/.env.example` yet" (it
   is there now) and that `REDIS_URL` is "planned … Nothing reads it yet" (the Redis connection,
   adapter and limits read it).
7. `README.md`, API contract: not yet described:
   - `PUT /api/comments/:id/reactions` (emoji reactions);
   - `GET/POST /api/boards/:id/views` and `PATCH/DELETE /api/boards/:id/views/:viewId` (saved views);
   - `GET /api/boards?today=YYYY-MM-DD` and `counts.overdue`;
   - the new `workload` board view;
   - HTML email bodies, sent together with the text.
8. `docs/reviews.md`: says the final `server/.env.example` text "isn't applied yet", but the
   template now has `TRUST_PROXY` and no `EMAIL_HOST`/`EMAIL_PORT`/`EMAIL_USER`/`EMAIL_PASSWORD`.
   **Verify** with Manish that the current text is the one he confirmed, then update the entry.
9. `docs/reviews.md`: record each owner's review of the recent work (section 5.5) as their answers
   arrive.

### 5.3 Decisions only you can make

10. **About page roles**: `AboutPage.jsx` says "3 roles (Owner/Admin, Member and Viewer)", while
    `tests/e2e/landing.cy.js` expects "4 roles". The app has four roles (owner, admin, member,
    viewer). Decide the wording; Priyanka then changes the page or the test.
11. **Deferred product decisions** (README, "Open decisions for Tirth and Aadarsh"):
    - retrying edits after 429/5xx instead of undoing them (review item C10);
    - keeping unsent writes when a session ends (C12);
    - the per-IP rate limit (300 requests per 15 minutes), which a team on one network may reach;
    - logout when the refresh cookie belongs to someone else;
    - how member `color` is sent.
12. **Not built, decide whether they are in scope**:
    - email for `comment` and `role` notifications;
    - an API to switch workspaces;
    - AI board summaries;
    - Integrations.
13. **Render spending** for Redis (Key Value) and production compute (Redis decision 8 is approved
    "as architecture only"; creating paid resources needs your separate approval).
14. **Real-backend browser tests in CI**: they run locally only, by your earlier decision. Decide
    whether Manish adds them to CI.

### 5.4 External checks only you can run (they need real accounts)

15. **Cloudinary**: `server/tests/external/cloudinary.live.mjs` has never run against a real account
    (README, "Implemented, awaiting external verification").
16. **Resend**: no email has been sent through real Resend. After staging exists, send each email
    type once to a team address and check it in Gmail, Outlook and a phone. The HTML emails load
    fonts from Google Fonts; decide whether to keep that one outside request.
17. **Valkey**: Render Key Value runs Valkey 8. A local Valkey 8.1.13 compatibility test was run
    during development (December 2026), and a readiness fix for password-less Redis URLs came out
    of it. `docs/deployment.md` still says SyncSpace "has not been tested against Valkey 8". **Verify**
    the result, then give Manish the facts so he records them in his document.

### 5.5 Security

18. **`AUDIT.md`** (local only, never committed): check each finding is fixed, then delete the file,
    as its `.gitignore` comment says.
19. **Development-only dependency advisories** (`npm audit` in `server/`, 2026-12-14): production
    dependencies have **0** vulnerabilities (the real MongoDB driver is 7.9.1). The advisories are
    in test and dev tools: 3 critical in an old MongoDB driver bundled inside `mongodb-memory-server`
    (Mimansa investigates the upgrade), and 19 moderate through `jest` and `nodemon`. Approve or
    refuse upgrades; `client/` has 0.
20. **The repository is public.** Before every merge, check that no secret, personal data or audit
    detail is in the diff.

### 5.6 Tests missing or unsteady (your area)

21. Reactions: `commentReactions.test.js` covers the standalone database path only; there is no test
    for the transaction path (replica set), as `commentTransactions.test.js` has for other comment
    writes.
22. The full backend suite takes about 10 minutes. Under load (Cypress running at the same time),
    one invitation-resend race test (`invitationManage.test.js`, "five resends at once") returned a
    different valid answer once in December 2026. It passed in every clean full run since. **Verify** whether it needs a longer wait or is expected under heavy load.

---

## 6. What to report

To the team, after each step of section 1: the branch and commit pushed, the pull request link,
CI results per job, the merge commit, and when `main` is protected.

After each pull request you merge: what it changed, the tests run by its author and by CI, and
anything left for another member.

## 7. Rules (the same for everyone)

- Never push to `main` after the baseline; never force-push.
- No `git reset --hard`, `git clean`, `git checkout -- .`, `git restore .` or rebasing a pushed branch.
- Stage by name and review with `git diff --cached` (the baseline's `git add -A` is the one exception).
- Never commit `.env` files, secrets, `AUDIT.md` or the two locally excluded files.
- Pull and read others' changes before integrating; report conflicts to the owner instead of
  resolving their files yourself.
