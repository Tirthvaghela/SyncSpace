# Manish: DevOps guide

You own DevOps: Docker, Nginx, CI/CD (GitHub Actions), Render, the Redis infrastructure, and logging
and monitoring. Your branch is **`feature/devops-manish`**.

Checked against the project on 2026-12-14. Items marked **verify** were not confirmed.

## 0. Before you start: wait for the baseline

The complete project is not on GitHub yet. Tirth first publishes it as one "baseline" pull request
and merges it into `main`. **Do not start until Tirth says the baseline is merged**, except for
watching the baseline pull request's CI run (task 1), which is the first CI run the project has ever
had.

- The **baseline** is the whole current project, put on `main` once by Tirth.
- **Your work** is the new changes you make afterwards, on your own branch, starting from that
  baseline.
- A **pull request** is how your branch is checked by CI and merged into `main` after Tirth's review.

Never try to recreate or commit parts of the project yourself before the baseline exists.

**State of GitHub Actions today (2026-12-14):** no workflow has ever run, the repository has no
Actions secrets and no environments, and `main` is not protected (Tirth protects it after the
baseline).

---

## 1. Project setup (Windows 11, PowerShell)

### Run once per machine

```powershell
node --version     # 22.12 or newer 22.x, or 24.x (CI uses 22.24.0, set in .github/workflows/ci.yml)
npm --version
git --version
docker --version   # Docker Desktop, for the image and Compose checks
docker compose version
# If missing: winget install OpenJS.NodeJS.LTS ; winget install --id Git.Git -e ; winget install --id Docker.DockerDesktop -e
# Docker Desktop on Windows 11 uses WSL 2; start Docker Desktop before using docker.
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

In `server/.env` set `NODE_ENV=development`, `CLIENT_URL=http://localhost:5173`, a
`JWT_ACCESS_SECRET` you generate yourself
(`node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`), and a
**development** `MONGODB_URI`. Use a local MongoDB, or ask Tirth privately for a development
database user; never staging or production values on your laptop's `.env`. Leave `REDIS_URL` empty
unless you are testing Redis against a local Redis.

### Every working session: the app

```powershell
# Terminal 1: API on http://localhost:5000
cd server
npm run dev
Invoke-RestMethod http://localhost:5000/api/health
Invoke-RestMethod http://localhost:5000/api/health/ready

# Terminal 2: app on http://localhost:5173 (mock backend unless VITE_USE_MOCKS=false in client/.env)
cd client
npm run dev
```

### Tests: what CI runs, run locally

```powershell
cd server; npm test                                           # backend (about 10 minutes, no secrets)
cd server; npm test -- tests/config/redis.test.js tests/config/redisCommands.test.js tests/server/observability.test.js tests/api/monitoring.test.js tests/api/readiness.test.js
cd client; npm run build                                      # production build
cd client; npm run test:e2e -- --browser edge                 # Cypress, with `npm run dev` running in client/
```

### Docker and Compose, the same checks as CI's `images` job

The Compose file is a **production** stack: it refuses to start without an https `PUBLIC_URL`,
`TRUST_PROXY`, `MONGODB_URI`, `JWT_ACCESS_SECRET`, `RESEND_API_KEY` and `EMAIL_FROM`. For a local
check, use the same obviously fake placeholders CI uses (none is a real secret):

```powershell
$env:PUBLIC_URL='https://app.ci.invalid'; $env:TRUST_PROXY='2'
$env:MONGODB_URI='mongodb://db.ci.invalid:27017/syncspace'
$env:JWT_ACCESS_SECRET='ci-placeholder-not-a-secret-0000000000000000'
$env:RESEND_API_KEY='re_ci_placeholder'; $env:EMAIL_FROM='SyncSpace CI <ci@example.invalid>'

docker compose -f infra/docker/compose.yml config --quiet
docker compose -f infra/docker/compose.yml --profile local-mongo config --quiet
docker build -f infra/docker/server.Dockerfile -t syncspace-api:local .
docker build -f infra/docker/client.Dockerfile --build-arg VITE_API_URL=https://app.ci.invalid/api --build-arg VITE_SOCKET_URL=https://app.ci.invalid -t syncspace-web:local .
docker run --rm -e API_UPSTREAM=http://127.0.0.1:5000 syncspace-web:local nginx -t

Remove-Item Env:PUBLIC_URL, Env:TRUST_PROXY, Env:MONGODB_URI, Env:JWT_ACCESS_SECRET, Env:RESEND_API_KEY, Env:EMAIL_FROM
```

**Verify** the `nginx -t` line: CI runs it on a Docker network where `api` resolves (it uses
`API_UPSTREAM=http://api:5000`). Locally, any reachable upstream address should satisfy the syntax
check. The full production startup check is in `.github/workflows/ci.yml` (job `images`).

---

## 2. GitHub setup

### Run once

```powershell
git config --global user.name "Manish Sunil Chaudhari"
git config --global user.email "<the email on your GitHub account>"
git config --global pull.ff only
git ls-remote https://github.com/Tirthvaghela/SyncSpace.git     # lists branches: your access works
```

Authenticate: the first `git push` opens a browser sign-in (Git Credential Manager), or install the
GitHub CLI (`winget install --id GitHub.cli -e`, then `gh auth login`). With the CLI you can also
watch runs: `gh run list`, `gh run view <id> --log-failed`.

You have **write** access. Repository settings, secrets, environments and branch protection need
**admin** access, which only Tirth has today. For those, prepare the exact values and steps, and
Tirth enters them (or gives you a higher role).

### Create your branch (once, after the baseline is merged)

```powershell
git switch main
git pull
git switch -c feature/devops-manish
git push -u origin feature/devops-manish
git ls-remote --heads origin feature/devops-manish
```

### Each piece of work

```powershell
git branch --show-current          # must say feature/devops-manish
git status --short
git add .github/workflows/ci.yml infra/docker/compose.yml       # by name only
git diff --cached                  # review exactly what is staged: no secret, no real URL with a password
git commit -m "chore: add a Redis service for the multi-instance tests"
git push
```

Bring in others' merged work with `git fetch origin` and `git merge origin/main` (never rebase a
pushed branch). On a conflict in a file you don't own: `git merge --abort`, then tell the owner and
Tirth.

### Pull requests

GitHub → **Compare & pull request**, base **`main`**, compare **`feature/devops-manish`**. CI runs on
your pull request, which is how you test workflow changes; Deploy never runs for a pull request.
Tirth reviews and merges.

---

## 3. What you own

| Area | Files |
| --- | --- |
| Docker and Nginx | `infra/docker/*` (Dockerfiles, `.dockerignore` files, `compose.yml`), `infra/nginx/*` |
| CI/CD | `.github/workflows/ci.yml`, `.github/workflows/deploy.yml` |
| Render | `render.yaml` |
| Documents | `docs/deployment.md`, `docs/redis-plan.md` (Aadarsh co-owns the real-time parts) |
| Redis connection | `server/src/config/redis.js` |
| Logging and monitoring | `server/src/config/monitoring.js`, `server/src/utils/{logger,metrics}.js`, `server/src/middleware/requestContext.js`, `server/src/services/{errorReporter,monitoringService}.js`, `server/src/jobs/recordedRun.js` |
| Server environment template | `server/.env.example` (names and comments only, never real values) |
| Tests | `server/tests/config/{redis,redisCommands}.test.js`, `server/tests/server/observability.test.js`, `server/tests/api/{monitoring,readiness}.test.js` |

**Shared, needs the other owner's review:** `server/src/realtime/redisAdapter.js` is Aadarsh's; you
review it.

**Ask the owner first** before changing:
- rate limits (`middleware/rateLimiter.js`, `services/rateQuotas.js`): Tirth;
- `server/src/realtime/*`: Aadarsh;
- models: Mimansa;
- `client/src/*`, including the Monitoring page UI: Priyanka;
- any dependency change: Tirth's approval.

## 4. Your tasks

1. **First CI runs.** CI has never run. Watch it on Tirth's baseline pull request and again on
   `main` after the merge (`gh run list`). If a job fails for an infrastructure reason (runner,
   Docker, Compose, Nginx, caching, Node version), fix it on your branch and open a pull request.
   Tell Tirth about code failures. Until CI is green, nobody's pull request shows a meaningful
   result, so this comes first.
2. **Deploy workflow, before the baseline merge, with Tirth.** After CI passes on `main`,
   `deploy.yml` starts, finds no deploy hooks and stops with "Deploy hooks are not configured for
   this environment": nothing deploys, but it is a failed run, and GitHub creates an empty `staging`
   environment. Agree with Tirth whether to disable the workflow until Render is ready.
3. **Branch protection check names.** After the first CI run, give Tirth the exact check names to
   require on `main` (from `ci.yml`: `Backend tests`, `Client production build`,
   `Cypress (mock backend)`, `Docker images and production startup`; **verify** them in the run).
4. **Render staging.** Only after Tirth approves the cost:
   - settle the pending decisions in `docs/deployment.md` ("Redis on Render"): the provider, the
     connection method (internal without TLS, or external TLS), and the project, environments and
     plans;
   - create the staging services from `render.yaml`;
   - enter every `sync: false` value in the Render dashboard.
5. **GitHub environments and secrets** for `deploy.yml`: `staging` and `production` environments
   (production with a required reviewer), secrets `RENDER_API_DEPLOY_HOOK` and
   `RENDER_WEB_DEPLOY_HOOK`, variables `PUBLIC_URL` and `API_URL`, per environment. Prepare them; Tirth
   enters them (admin access).
6. **Redis phase D** (`docs/redis-plan.md` and `docs/deployment.md`, "Scaling beyond one API
   instance"; none of these exist yet):
   - a Redis service container in CI, which Aadarsh's multi-instance tests need;
   - a Redis service in `infra/docker/compose.yml`, which today passes `REDIS_URL` through but
     runs no Redis;
   - a Redis (Key Value) resource per environment in `render.yaml`, after the decisions in task 4.
7. **Monitoring minimum before the demo** (`docs/deployment.md`, "Not yet in place"):
   - an external uptime check on `/api/health/ready` for each environment that alerts the team;
   - a log drain or monitor with the listed alerts;
   - an error-reporting provider, which needs Tirth's approval.
8. **Out-of-date lines in your documents:**
   - `docs/redis-plan.md` still describes a high-severity `ws` advisory (`ws` below 8.23.0). Both
     lockfiles now resolve `ws` 8.23.1. Re-check with `npm ls ws` in `server/` and `client/`, then
     update the note.
   - `docs/deployment.md` says SyncSpace "has not been tested against Valkey 8". A local Valkey
     8.1.13 test was run during development; Tirth gives you its facts, and you record them.
9. **`server/.env.example`.** `docs/reviews.md` says the final text you confirmed "isn't applied
   yet", but the template now has `TRUST_PROXY` and no old `EMAIL_*` settings. Check that it is the
   text you confirmed, and tell Tirth so the record is corrected.
10. **Review, not implement:** Aadarsh's WebSocket-only transport change (Nginx already forwards
    upgrades; check Render), and his changes to `redisAdapter.js`.
11. **Real-backend browser tests in CI** (`tests/e2e-real/run.mjs`): only if Tirth decides to add
    them. They run locally today by his decision.

## 5. Tests you must run before every pull request

- For workflow changes: the pull request's own CI run must pass. Read its log, not just the badge.
- For Docker, Compose or Nginx changes: the commands in section 1 ("Docker and Compose").
- For `config/redis.js` or monitoring code: the test files listed in section 1, and the full
  `npm test` before a larger pull request.

Expected outcome: every CI job green, images build, `nginx -t` passes, and no log line or file
contains a secret.

## 6. What to report

To Tirth after each task: what changed, the files, the CI run links and job results, the decisions
made (with who made them), values Tirth must enter in GitHub or Render (names only, never the
values in chat), and costs that need his approval.

## 7. Dependencies on others

- **Tirth**: the baseline; admin settings, secrets and environments; approval of any spending and
  dependency change.
- **Aadarsh**: the multi-instance tests that need your Redis service in CI.
- **Mimansa**: her agreement before the search index job runs on staging or production.

## 8. Rules

- Never push to `main`; always a pull request from `feature/devops-manish`.
- Never put a secret, deploy hook, token or real connection string in a file, a workflow, a log, a
  pull request or a chat. GitHub secrets and the Render dashboard only.
- Don't edit others' files without asking first.
- Never deploy, create paid resources or change repository settings without Tirth's go-ahead.
- No `git push --force`, `git reset --hard`, `git clean`, `git checkout -- .`, `git restore .`, or
  rebasing a pushed branch.
- Small, focused commits (`type: summary`, such as `chore:` for workflow and infrastructure
  changes); stage by name and review with `git diff --cached`.
- Report conflicts; never resolve someone else's work without their permission.
