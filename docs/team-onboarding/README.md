# SyncSpace team onboarding

How the five of us move SyncSpace onto GitHub and work on it together. Each member also has a
personal guide that can be followed on its own:

| Member | Guide |
| --- | --- |
| Tirth Vaghela (project owner) | [Tirth.md](Tirth.md) |
| Priyanka Awachar | [Priyanka.md](Priyanka.md) |
| Aadarsh Tripathi | [Aadarsh.md](Aadarsh.md) |
| Mimansa Narendra Patle | [Mimansa.md](Mimansa.md) |
| Manish Sunil Chaudhari | [Manish.md](Manish.md) |

Facts below were checked on 2026-12-14 against the local project and the GitHub repository
<https://github.com/Tirthvaghela/SyncSpace>. Anything marked **verify** was not confirmed.

## 1. Where things stand

- **GitHub today.** `main` has three commits: the initial project structure, the first
  frontend/backend/testing commit, and the merge of pull request #1. That is an early version of
  the project, not the current one.
- **The real project is on Tirth's machine, not yet on GitHub.** About 492 files have changed
  locally: new files, edited files, and 7 old files deleted. VS Code shows this as "622 changes"
  because it lists 130 of these files twice (once staged, once with later edits).
- **It is one connected piece of work.** The frontend, backend, real-time code, database models,
  tests, Docker, CI and deployment files were built together and depend on each other. A part of
  it on its own does not build or pass its tests.
- **The repository is public.** Anything pushed can be read by anyone. Never push secrets.
- **Everyone already has write access** to the repository (checked 2026-12-14).
- **`main` is not protected yet.** Anyone with write access could push to it directly. Tirth
  turns on protection right after the baseline (section 3).

## 2. Three different things: baseline, your work, pull requests

| | What it is | Who | When |
| --- | --- | --- | --- |
| **Baseline** | The complete current project, committed once as a whole and merged into `main` | Tirth only | First, before anyone else starts |
| **Your work** | New changes you make, on your own branch, starting from the baseline | Each member | After the baseline is on `main` |
| **Pull request (PR)** | How your branch is checked by CI, reviewed and merged into `main` | You open it, Tirth reviews and merges | Whenever a piece of your work is ready |

**Do not** try to commit "your part" of the 622 local changes yourself. Those changes exist only on
Tirth's machine, and splitting them would put broken, half-projects on GitHub. They go up together,
once, as the baseline. Your branch starts from that baseline and contains only your new work.

## 3. Order of work

1. **Tirth publishes the baseline** ([Tirth.md](Tirth.md), "Publishing the baseline"): one branch,
   `chore/project-baseline`, one pull request to `main`, CI runs on it, Tirth merges it.
2. **Tirth protects `main`**: changes only through pull requests, with CI passing.
3. **Everyone clones the repository fresh** (or updates an old clone) and checks that the project
   installs, builds and passes its tests on their machine.
4. **Everyone creates their own branch** from the new `main` and pushes it.
5. **Reviews of recent work, in parallel.** Several features were added after the last recorded
   reviews (`docs/reviews.md`). Each owner reviews their part (listed in their guide) and reports.
6. **Manish makes CI green on `main`** if the first runs fail. Until CI passes, nobody's pull
   request can show a meaningful result, so this comes before new feature work is merged.
7. **New work, in small pull requests**, in the dependency order below.

### Dependencies between members

```
Tirth: baseline on main ──► Manish: CI green ──► everyone's pull requests can be merged
Manish: Redis service in CI ──► Aadarsh: multi-instance tests (Redis phase E) can run in CI
Mimansa: model review ──► Tirth: API changes that touch those models
Aadarsh: socket/presence changes ──► Priyanka: UI that uses them (and her review of the client side)
Tirth: API contract changes ──► Priyanka: matching change in the mock backend (client/src/mocks)
Manish: Render staging (after Tirth approves the cost) ──► Mimansa: search index run on staging
```

## 4. Ownership matrix

| Member | Primary ownership | Main folders | Branch |
| --- | --- | --- | --- |
| Tirth | Backend APIs, authentication, search API, email, attachments (Cloudinary), integration, releases | `server/src/{controllers,routes,services,validators,middleware}`, `server/src/services/{auth,email}`, `server/tests/api`, `tests/e2e-real`, `README.md`, `CLAUDE.md`, `docs/reviews.md` | `chore/project-baseline` (once), then `feature/backend-tirth` |
| Priyanka | Frontend: every page and component, boards and drag and drop, search UI, frontend API layer, mock backend, browser tests | `client/src` (except the real-time client below), `client/*.js` config, `tests/e2e` | `feature/frontend-priyanka` |
| Aadarsh | Real-time: Socket.io server, board events, presence, live notes (server and real-time client), real-time tests, load test | `server/src/realtime`, `server/src/services/{noteDocs,noteService}.js`, note routes/controller/validator, `client/src/services/{socket,realtime}`, `client/src/stores/presenceStore.js`, `server/tests/realtime`, `tests/load` | `feature/realtime-aadarsh` |
| Mimansa | Database: Mongoose models and indexes, search schema and index jobs, test database setup, database test coverage | `server/src/models`, `server/src/jobs/{searchIndexes,createSearchIndexes,backfillSearchFields,runBackfillSearch}.js`, `server/tests/models`, `server/tests/setup/database.js` | `feature/database-mimansa` |
| Manish | DevOps: Docker, Nginx, CI/CD, Render, Redis infrastructure, logging and monitoring | `infra/`, `.github/workflows/`, `render.yaml`, `docs/deployment.md`, `docs/redis-plan.md`, `server/src/config/{redis,monitoring}.js`, `server/src/utils/{logger,metrics}.js` | `feature/devops-manish` |

The full file lists, with the shared files that need two people, are in each guide. A file not
listed for anyone belongs to Tirth.

## 5. Rules for everyone

- **Never push to `main`.** All changes reach `main` through a pull request.
- **Work only on your own branch**, and check which branch you are on before editing
  (`git branch --show-current`).
- **Do not edit another member's files without asking them first.** If your work needs a change
  there, message the owner; agree who makes it.
- **Never commit** `.env` files, passwords, API keys, connection strings, tokens, the security
  audit (`AUDIT.md`), personal documents, or anything from `node_modules`, `dist` or `coverage`.
  Only the `.env.example` templates are tracked, and they hold no real values.
- **No destructive Git commands**: no `git push --force`, `git reset --hard`, `git clean`,
  `git checkout -- .`, `git restore .`, `git stash drop`, or `git rebase` on a pushed branch. If
  you think you need one, ask Tirth first.
- **Stage files by name**, never with `git add .` or `git add -A` (only Tirth's one-off baseline
  uses `-A`, after checks). Review with `git diff --cached` before every commit.
- **Small, focused commits** with messages in the form `type: summary`, such as
  `fix: keep the card pane open after a move`. Types: `feat`, `fix`, `docs`, `test`, `refactor`,
  `chore`.
- **Bring in `main` by merging, not rebasing**: `git fetch origin`, then `git merge origin/main`.
- **On a merge conflict, stop.** Don't resolve a conflict in someone else's file by guessing;
  run `git merge --abort` and tell the owner and Tirth.
- **Run your tests before every push**, and say in the pull request which ones you ran and their
  result. Never claim a test passed without running it.
- **JavaScript only**, ES modules, no new dependencies without Tirth's approval (`CLAUDE.md`).

## 6. Getting secrets safely

Nobody needs a production secret to develop. What each person needs:

| Value | Who needs it | Where it comes from |
| --- | --- | --- |
| `JWT_ACCESS_SECRET` (server) | Anyone running the backend | Generate your own, locally: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"` |
| `MONGODB_URI` (server) | Anyone running the backend against a database | Your own development database: a local MongoDB, or a database user Tirth creates for you on the development Atlas cluster, sent privately (direct message or password manager), never in a group chat, issue or commit. Never a production database |
| Resend, Cloudinary, Redis, Render values | Nobody, for local development | Development works without them: emails stay in `GET /api/dev/emails`, attachments are off, Redis is off |
| Render and GitHub Actions secrets | Manish and Tirth only | Entered in the Render dashboard and GitHub settings, never in files |

The browser tests and server tests need **no** secrets: the server tests start their own in-memory
MongoDB, and the frontend runs on a mock backend by default.
