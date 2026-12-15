# Deploying SyncSpace

Owner: Manish (DevOps). SyncSpace has **never been deployed**. Status of each part is stated
plainly; "not yet run" means the file exists and was checked, but has not been executed against
a real platform.

| Part | File | Status |
| --- | --- | --- |
| API image | `infra/docker/server.Dockerfile` | Written; not built yet (no Docker on the authoring machine). Built in CI (`images` job), which has not run yet. |
| Web image (Nginx + app) | `infra/docker/client.Dockerfile`, `infra/nginx/*` | Written; not built yet. Built and smoke-tested in CI, which has not run yet. |
| Single-origin stack | `infra/docker/compose.yml` | Written; not run yet (no Docker on the authoring machine). Its configuration is checked in CI (`images` job), which has not run yet. |
| CI | `.github/workflows/ci.yml` | YAML and every shell step checked (`bash -n`); first runs on the first pull request to `main`. Not run yet. |
| Deploys to Render | `.github/workflows/deploy.yml`, `render.yaml` | YAML and shell steps checked; needs Render services, GitHub secrets and settings. Not run. |
| Load and latency test | `tests/load/realtimeLatency.mjs` | Run; results in `tests/load/README.md`. |

## Architecture: one public origin

**Recommended: one origin with Docker and Nginx.** People open one address, `PUBLIC_URL` (for
example `https://syncspace.example.com`; no real domain is chosen yet), and everything is under it:

```
browser ──https──▶ TLS terminator ──http──▶ web (Nginx, :8080) ──▶ api (Express + Socket.io, :5000)
                   (platform load              │                        │
                    balancer, Caddy…)          ├ /            the app   ├ MongoDB (MONGODB_URI)
                                               ├ /qr, /b/… → index.html ├ Redis (REDIS_URL, optional)
                                               ├ /api/      → api       ├ Resend (email)
                                               └ /socket.io/→ api (WebSocket and polling)
                                                                        └ Cloudinary (attachments, REST)
```

- **Why one origin:** the refresh cookie (`syncspace_refresh`, `Path=/api/auth`) is then
  first-party. Browsers that block third-party cookies (Safari on iPhone and Mac, and others)
  keep it, so people stay signed in across reloads, and the phone stays signed in for QR sign-in.
- **QR sign-in:** the code on the login page links to `PUBLIC_URL/qr#t=…` (built from the page's own
  address), which Nginx answers with the app. Code creation, claim and cancel send the page's own
  origin, which equals `CLIENT_URL`, so the API's origin check passes without any change.
- **Attachments** go from the browser straight to Cloudinary with a signed upload; they do not pass
  through Nginx or the API.

**Alternative: Render with two services** (`render.yaml`: the API as a Docker web service, the app
as a static site). The app and the API then have different addresses, and `*.onrender.com`
counts as a different site for each service, so browsers that block third-party cookies drop the
refresh cookie: people are signed out on every reload, and QR sign-in on an iPhone needs a
password log-in on the phone every time. **Do not use it with the default `onrender.com`
addresses.** Either give both services addresses on one domain (`app.example.com` and
`api.example.com`), or run the web image (`client.Dockerfile`, with `API_UPSTREAM` pointing at the
API's private address) as the one public service. Changing `render.yaml` for that is a separate,
approved step.

## Settings

Names only; values live on the host (Render dashboard, an untracked `infra/docker/.env`, or the
shell), or in GitHub environment secrets. Never commit them, never print them in logs or chat.
**Backend secrets never go in `VITE_*` variables**: those are built into the bundle every visitor
downloads.

| Where | Name | Notes |
| --- | --- | --- |
| API | `NODE_ENV` | `production` (staging too). Required; nothing is guessed |
| API | `CLIENT_URL` | The public https address people open: `PUBLIC_URL` in Compose. CORS origin, the origin check on cookie and QR routes, links in emails. https is required in production |
| API | `TRUST_PROXY` | How many proxies in front of the API are believed about the client address (0 to 10). Required in production. Count them for the real deployment: "Trusted proxies (`TRUST_PROXY`)". Too low: every visitor shares one address (rate limits, the device shown at QR sign-in). Too high: a visitor can fake their address |
| API | `MONGODB_URI` | Atlas (a separate database for staging), or the Compose `local-mongo` MongoDB |
| API | `JWT_ACCESS_SECRET` | 32+ random characters; Render can generate it |
| API | `RESEND_API_KEY`, `EMAIL_FROM` | Required in production; the sender's domain must be verified in Resend |
| API | `REDIS_URL` | Required on Render for both API services (approved; declared in `render.yaml` with `sync: false`), each pointing at **its own** Redis, entered by hand in each service's dashboard. `redis://` or `rediss://` (TLS); which one is a pending decision ("Redis on Render", "Connection method"). Empty means no Redis: rate limits count in the one process's memory. Read and checked at startup: set but unusable stops the server. See "Redis on Render" |
| API | `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Needed in every deployed environment: file attachments are a project requirement. The server starts without them (attachments then answer 503), and refuses to start with only some. Set all three as secrets. Use a separate Cloudinary account or at least a separate environment folder for staging (files go under `syncspace-<NODE_ENV>/`). Check them once with `node server/tests/external/cloudinary.live.mjs` |
| API | `METRICS_TOKEN` | Optional secret, 24+ random characters: turns on `GET /api/health/metrics` for `Authorization: Bearer <token>`. Generate with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` |
| API | `DUE_REMINDER_TIME_ZONE`, `DUE_REMINDER_HOUR`, `DUE_REMINDER_DAYS` | Optional; the team uses `Asia/Kolkata` |
| API | `LOG_LEVEL`, `LOG_FORMAT` | Optional; production defaults are `info` and `json` |
| API | `PORT` | `5000` in the image; Render sets its own |
| Web build | `VITE_API_URL`, `VITE_SOCKET_URL` | Public addresses, built into the bundle: `PUBLIC_URL/api` and `PUBLIC_URL` on one origin (Compose sets them from `PUBLIC_URL`). Never secrets. A build fails without them, but accepts any http(s) address: check them |
| Compose only | `PUBLIC_URL` | The https address people open; sets `CLIENT_URL` and both `VITE_*` |
| Compose only | `WEB_BIND`, `WEB_PORT` | Where Nginx is published: `0.0.0.0:8080` by default. Use `WEB_BIND=127.0.0.1` when the TLS terminator runs on the same machine |
| GitHub `staging` / `production` environments | secrets `RENDER_API_DEPLOY_HOOK`, `RENDER_WEB_DEPLOY_HOOK`; variables `API_URL`, `PUBLIC_URL` | Used by `deploy.yml`. None exist yet |

The API refuses to start, naming the setting, when a required one is missing or unusable
(`server/src/config/env.js`, `server/src/server.js`; tested in
`server/tests/server/startupConfig.test.js`). Compose refuses to start too, naming the setting,
when `PUBLIC_URL`, `TRUST_PROXY`, `MONGODB_URI`, `JWT_ACCESS_SECRET`, `RESEND_API_KEY` or
`EMAIL_FROM` is missing.

Before the first deploy that includes search (and after any change to a search index), run
`node src/jobs/createSearchIndexes.js --dry-run` against the target database, then `--write`
with Mimansa's agreement. It reads `MONGODB_URI` as the server does: from `server/` on a machine
with that setting, or, with Compose, inside the API container, which already has it:
`docker compose -f infra/docker/compose.yml exec api node src/jobs/createSearchIndexes.js --dry-run`. The server would otherwise build the indexes when it starts;
a text index build reads the whole collection, so it should not be left to a deploy.

## Docker: build and start

Needs Docker with Compose 2.20 or newer. From the repository root:

1. Put the settings in `infra/docker/.env` (ignored by Git) or the shell: at least `PUBLIC_URL`,
   `TRUST_PROXY`, `MONGODB_URI`, `JWT_ACCESS_SECRET`, `RESEND_API_KEY` and `EMAIL_FROM`.
2. Check the settings without starting anything:
   `docker compose -f infra/docker/compose.yml config --quiet`. It prints nothing when they are
   complete, and names any missing setting. (Without `--quiet` it prints the whole configuration,
   secrets included: do not paste that anywhere.)
3. Start, with MongoDB elsewhere (Atlas):
   `docker compose -f infra/docker/compose.yml up -d --build`.
   Or with MongoDB in the same project (a one-member replica set, so transactions work as on
   Atlas, data in the `mongo-data` volume): set
   `MONGODB_URI=mongodb://mongo:27017/syncspace?replicaSet=rs0`, then
   `docker compose -f infra/docker/compose.yml --profile local-mongo up -d --build`.
4. `docker compose -f infra/docker/compose.yml ps`: `api` and `web` should be `healthy`. The web
   container starts only once the API answers `/api/health/ready`.

**Images.**
- **API** (`server.Dockerfile`): Node 22 LTS, pinned to **22.24.0**, the latest 22.x release on
  2026-12-11 (a security release). `NODE_VERSION` is the same in both Dockerfiles and in CI; change
  all three together. Moving to Node 24 needs its own compatibility review first. The one native
  module, `argon2`, uses Node-API with prebuilt Linux binaries, so a Node 22 patch needs no rebuild.
  Production dependencies only, the image's unprivileged `node` user, no `.env` file and no
  tests. `HEALTHCHECK` on `/api/health`. `docker stop` sends SIGTERM, and `src/lifecycle.js`
  closes Socket.io, the jobs, Redis and MongoDB before exiting. That can take up to about 20 s,
  so Compose gives it 30 s (`stop_grace_period`); with plain `docker`, use `docker stop -t 30`.
- **Nginx and a replaced API container:** Nginx looks up the `api` address once, when it starts.
  Compose restarts `web` whenever it recreates `api` (`depends_on: restart: true`), so an update
  or a rollback does not leave Nginx pointing at the old container.
- **Web** (`client.Dockerfile`): builds the app with `VITE_API_URL` and `VITE_SOCKET_URL` (build
  arguments), then copies only the built files into `nginx:1.27-alpine`. The development
  dependencies and the mock backend stay in the build stage; a production build never contains
  the mocks (`client/buildConfig.js`; CI checks the bundle). `HEALTHCHECK` on `/healthz`.

**Persistent storage:** only the `local-mongo` MongoDB has a volume. The API and Nginx keep
nothing on disk: files are in Cloudinary, and everything else is in MongoDB (and Redis, when set).

**Updating:** tag the running images first ("Rollback", step 1), then `git pull` and
`docker compose -f infra/docker/compose.yml up -d --build`.

## Nginx routing

`infra/nginx/default.conf.template`, filled in by the Nginx image at start (`API_UPSTREAM`,
default `http://api:5000`):

| Path | Goes to | Notes |
| --- | --- | --- |
| `/api/` | the API | 60 s read timeout; request bodies up to 1 MB, as the API's own JSON limit |
| `/socket.io/` | the API | WebSocket upgrade (`Upgrade` and `Connection` headers), and the HTTP long-polling fallback on the same path; 1 h timeouts for long-lived connections |
| `/assets/` | built files | Cached for a year (file names carry a content hash) |
| anything else | the file, or `index.html` | The app's own routes: `/qr`, `/login`, `/b/…`; `Cache-Control: no-cache` |
| `/healthz` | Nginx itself | Liveness of the web container |

- **Headers to the API:** `Host`; `X-Forwarded-For` (the address Nginx saw, appended);
  `X-Forwarded-Proto` (what the TLS terminator in front says, else Nginx's own scheme); and
  `X-Request-Id`, Nginx's own ID, which the API uses in its logs and answers.
- **Security headers on the app's pages** (`security-headers.conf`): `X-Content-Type-Options`,
  `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, and
  `Permissions-Policy` turning off camera, microphone and location. QR sign-in does not need the
  camera in the page: the phone's own camera app opens the link. The API sets its own headers
  (helmet).
- **One API instance** behind it. Several instances behind one Nginx would need sticky sessions
  for Socket.io long-polling, and multi-instance real-time is not supported yet anyway.

## HTTPS

Nginx here listens on plain HTTP, port 8080; **TLS must end in front of it.** The API needs it:
in production `CLIENT_URL` must be https, and the refresh cookie is `Secure` (sent only over
https).

- **Options:** the hosting platform's load balancer, or Caddy (automatic Let's Encrypt
  certificates) or another Nginx with certbot on the same machine, forwarding to `web:8080`
  (`WEB_BIND=127.0.0.1`).
- **The terminator must** forward `Host`, add `X-Forwarded-For`, set `X-Forwarded-Proto: https`,
  pass WebSocket upgrades on `/socket.io/`, and allow long-lived connections (an idle timeout of
  60 s or more; Socket.io pings every 25 s).
- **Then** count the proxies and set `TRUST_PROXY`: next section.
- **Redirect** http to https at the terminator. HSTS
  (`Strict-Transport-Security: max-age=31536000`) belongs there too, once https is known to work:
  browsers then refuse plain http for the whole year, so add it last.

## Trusted proxies (`TRUST_PROXY`)

The API takes the client's address from `X-Forwarded-For`, believing exactly `TRUST_PROXY`
proxies counted back from itself. Rate limits, the email protections and the device shown at QR
sign-in all depend on it. **Count the proxies of the real deployment; do not assume a number.**
Too low, and every visitor shares one proxy's address: one person's failed log-ins lock out
everyone, and the phone shows the proxy's address at QR sign-in. Too high, and a visitor can put a
made-up address in `X-Forwarded-For` and have it believed, which gets round the rate limits.
Never add one "to be safe".

| Topology (browser → … → API) | Proxies | `TRUST_PROXY` |
| --- | --- | --- |
| Nginx alone, nothing in front (no TLS: not for production) | Nginx | 1 |
| One TLS terminator or load balancer → Nginx (Caddy on the same machine, or a platform load balancer) | terminator, Nginx | 2 |
| CDN in proxy mode → load balancer → Nginx | CDN, load balancer, Nginx | 3 |
| Render, the API service reached directly (`render.yaml` today) | Render's proxy | 1, to be measured |
| Render, the web image as the public service in front of the API | Render's proxy, Nginx | 2, to be measured |

**Measuring it on staging,** before real users:
1. Find the public address of the machine you test from (a "what is my IP" page).
2. From that machine, open `PUBLIC_URL/api/health`.
3. Read Nginx's access log: `docker compose -f infra/docker/compose.yml logs web --tail 20`. The
   first field of the line is the address that connected to Nginx; the last field, in quotes, is
   the `X-Forwarded-For` Nginx received.
   - Last field `"-"` and the first field is your address: nothing in front of Nginx → **1**.
   - Last field exactly your address: one proxy in front of Nginx → **2**.
   - Last field "your address, another": two proxies in front → **3**, and so on: one more for
     each address after yours.
4. Check the result with QR sign-in: show a code on that machine and scan it. The phone's
   "Network address" must be your public address. A platform or terminator address there means
   `TRUST_PROXY` is too low.
5. Measure again whenever something is added in front (a CDN, a different load balancer).

## MongoDB and Redis

- **MongoDB:** Atlas for staging and production, each its own database (`MONGODB_URI`), with the
  server's address allowed in Atlas's network access list. Transactions need a replica set: Atlas
  is one, and so is the `local-mongo` service. Backups: Atlas's own; for `local-mongo`, back up the
  `mongo-data` volume (`mongodump`).
- **Redis:** approved for staging and production (below, "Redis on Render"), one separate instance
  each. With it, rate limits and email protections are shared and Socket.io events go through
  Redis, but presence and live notes are not shared yet, so still **one API instance**. Compose
  passes `REDIS_URL` through and runs no Redis of its own. Details on several instances: "Scaling
  beyond one API instance".

## Redis on Render

**Status: configured in `render.yaml`, not yet set up or tested on Render.** No Redis instance
exists for staging or production. `render.yaml` declares `REDIS_URL` (`sync: false`) on
`syncspace-api-staging` and on `syncspace-api`; it defines **no Redis resource**: creating one
(Render Key Value or another provider) is a paid step, done separately once its plan is chosen.

**Pending decisions** (none is made yet; nothing below chooses for them):
1. **Provider:** Render Key Value (Valkey 8) or another provider offering Redis 7.
2. **Connection method:** authenticated internal connections without TLS, or external TLS
   connections (Manish; see "Connection method").
3. **Render project, environments and plan** for staging and production (see "Separate instances").

**Requirements** (the same for both environments):
- **Redis 7.0 or newer.** Only a local Redis 7.0.15 has been tested.
- **Render Key Value runs Valkey 8, not Redis 7.** Render: new Key Value instances "automatically
  run Valkey" 8 (a fork of Redis 7.2.4), and new Redis instances cannot be created. **SyncSpace has
  not been tested against Valkey 8.** Valkey is not approved and is not described as compatible
  until those tests pass: at least the Lua scripts of the rate limits and quotas, the Socket.io
  Streams adapter, and the checks in "To verify" below.
- **Lua scripts allowed:** `EVAL`, `EVALSHA` and `SCRIPT LOAD`. The scripts call `GET`, `SET`,
  `INCR`, `PTTL`, `HGET`, `HSET`, `HINCRBY`, `PEXPIRE` and `TIME`. The Socket.io adapter uses
  `XADD`, `XREAD`, `XRANGE`, `PUBLISH` and `SUBSCRIBE`; the client sends `PING`. A provider that
  blocks any of these is not usable.
- **Memory policy: `noeviction`** (recommended). The rate-limit counters, the quota data and the
  adapter's stream must not be evicted: an evicting policy (Render Key Value's default is
  `allkeys-lru`) can delete a counter when memory runs short and silently loosen a limit. Every
  rate-limit and quota key expires with its window. See "Memory full" below for what happens
  instead with `noeviction`.
- **Connections:** about **three per API instance** (the shared client, plus the adapter's stream
  reader and subscriber), briefly more during a reconnect. With one instance, plan for at least 5.
- **One API instance** per environment. Do not scale the API until presence and live notes are
  shared ("Scaling beyond one API instance").

**Connection method (pending: Manish).** The server accepts `redis://` and `rediss://` (TLS).
On Render Key Value the two options are:
- **Internal URL, `redis://`:** over Render's private network, for services in the same workspace
  and region. Unauthenticated by default; **Enable Internal Authentication** (the instance's Info
  page, Connections) makes it require a password, and the internal URL then carries a user name and
  password. Authentication protects access; **it does not encrypt the connection**: Render does not
  describe internal traffic as TLS.
- **External URL, `rediss://`:** TLS and always authenticated, but off by default and reachable only
  from the addresses allowed in the instance's IP access settings. For Render services those are
  the region's outbound ranges, which are shared by every Render service in that region
  ("Outbound" in a service's Connect menu); never `0.0.0.0/0`.

Another provider's options differ; the same choice (TLS or private network, and authentication)
applies.

**Separate instances: staging and production never share a Redis.** Keys are prefixed
`syncspace:<NODE_ENV>:`, but staging also runs with `NODE_ENV=production`, and the adapter's stream
`syncspace:socket.io` has no environment in its name. On one shared Redis, staging would count
against production's limits and receive its real-time events. The server cannot tell the two
apart, so the separation is kept by configuration:
1. Create two Redis instances with names that say which is which (for example
   `syncspace-redis-staging` and `syncspace-redis-prod`), each with its own credentials. On Render
   Key Value that means **Enable Internal Authentication** on each, since internal connections are
   unauthenticated by default and any service in the same workspace and region can otherwise use
   them.
2. Set `REDIS_URL` on `syncspace-api-staging` to the staging one's URL, and on `syncspace-api` to the
   production one's. Never copy one service's value to the other.
3. Before the first deploy, and after any change, compare the two values' host names in the
   dashboard (without pasting them anywhere): they must differ.

**Additional isolation, if available (not configured).** Render's **Block cross-environment
connections** (a project environment's ••• menu) stops private-network traffic between
environments, so a staging service could not reach production's Redis even with a wrong URL. It
needs staging and production in separate environments of a Render project, and depends on the
workspace plan (Render limits Hobby workspaces to two environments per project). `render.yaml`
defines no projects or environments today, and **this protection is not set up**.

**Setting `REDIS_URL` (Blueprint, `sync: false`).** `sync: false` declares a variable whose value
is managed in the Render dashboard, never in `render.yaml`. Render asks for its value only when the
Blueprint is first created. **If the Blueprint already exists, Render ignores newly added
`sync: false` variables**: add `REDIS_URL` by hand on the **Environment** page of
**`syncspace-api-staging`** (its staging Redis URL) and of **`syncspace-api`** (its production
Redis URL). Copy each URL from its own Redis instance (on Render Key Value: the instance's Connect
menu) straight into the field; never into chat, tickets, a terminal or a local `.env`.

**Behaviour** (`server/src/config/redis.js`, `server/src/middleware/rateLimiter.js`,
`server/src/services/rateQuotas.js`):
- **`REDIS_URL` empty:** the server starts and logs `Redis: off (no REDIS_URL); running as one
  instance.`; `/api/health/ready` shows `"redis":"not-configured"`. Every rate limit counts in that
  one process's memory and starts again from zero at each restart or deploy. The per-account login
  lock is in MongoDB and is not affected.
- **`REDIS_URL` set but unusable** (not a URL, not `redis://`/`rediss://`, no host): the server
  refuses to start, naming the setting and never printing its value.
- **Redis unreachable at startup:** the server waits up to 10 s, then starts and keeps reconnecting
  in the background.
- **During an outage:** sign-up, password reset, verification resend and invitations (the limits
  that guard email sending) answer **503** with `Retry-After: 30`, and send nothing. Every other
  limit counts in that instance's memory until Redis is back; with one instance that is the same
  protection as without Redis. It recovers by itself, without a restart.
- **Memory full (with `noeviction`):** Redis refuses commands that need more memory. The server
  treats a failing command like an outage, request by request: the limits that guard email
  sending answer **503**, and the account-email and invitation-email quotas refuse (no email is
  sent); the other limits, and the notification-email quotas, count in that instance's memory.
  The warning `rate_limit.redis_unavailable` is logged. It recovers as keys expire with their
  windows. Not tested against a full Redis; whether real-time events between instances keep
  flowing then is not tested either (with one instance, other instances do not exist).
- **Readiness:** `/api/health/ready` reports `redis` as `not-configured`, `connecting`,
  `connected`, `reconnecting` or `disconnected`, and never fails because of Redis: an outage does
  not take the instance out of rotation. The metrics (`redis.connected`, `redis.errors`) and the
  Monitoring page show the same state.
- **Logs** name the event and an error code (`ECONNREFUSED`, `WRONGPASS`…), never the URL, host,
  user or password. Alerts: "Logs and alerts".

**Verified locally (not on Render):** the test suites with a Redis stand-in; against a local Redis
7.0.15, the shared counting by separate processes and the quota scripts; an unreachable Redis; and
startup without `REDIS_URL`. **Not tested:** Valkey 8, Render Key Value, any provider's TLS, and a
Redis whose memory is full.

**To verify on each environment once its Redis exists** (staging first):
1. The deploy logs show `Redis connected`, and `/api/health/ready` shows `"redis":"connected"`.
2. Six "forgot password" requests from one computer within 15 minutes (any email address; the
   limit is per client IP): the sixth answers 429.
3. Restart the service and repeat once: still 429 (the count is in Redis, not lost on restart).
4. The provider's dashboard shows about three client connections, and no rejected commands.

## Health checks and troubleshooting

- `GET /api/health`: liveness, never touches the database. Used by the API image's
  `HEALTHCHECK`, so a database outage does not get a healthy process restarted.
- `GET /api/health/ready`: 200 only with the database connected, else 503. Used by Render's
  `healthCheckPath` (traffic moves to a new deploy only once it is ready) and by the deploy
  smoke check. It also reports `redis` (`not-configured`, `connecting`, `connected`,
  `reconnecting` or `disconnected`), which never decides readiness: a Redis outage must not take
  instances out of rotation or cause a restart loop.
- `GET /healthz` on the web image: Nginx itself.
- `GET /api/health/metrics`: this instance's counters, latency, job states and dependencies,
  only with `Authorization: Bearer <METRICS_TOKEN>` (404 without the setting). Not for load
  balancers; for a monitor or a person investigating. Each instance reports its own numbers.

### Troubleshooting

| Symptom | Likely cause | Check |
| --- | --- | --- |
| The API exits at start, naming a setting | A required setting is missing or unusable | Its log line names it; nothing secret is printed |
| `api` never healthy; `/api/health/ready` 503 | MongoDB unreachable | `MONGODB_URI`; Atlas network access list; `docker compose logs api` |
| Every request refused with 403 "not allowed from that site" | `CLIENT_URL` is not exactly the address in the browser | Scheme, host and port must match; no path |
| Signed out on every reload | Refresh cookie not kept: app and API on different sites, or not https | One origin (this setup), https at the terminator |
| Real-time works only after a delay; browser shows polling | WebSocket upgrade blocked by the terminator | It must pass `Upgrade`/`Connection` on `/socket.io/`; Socket.io falls back to polling meanwhile, so the app still works |
| Everyone hits rate limits together; QR shows the same IP for every device | `TRUST_PROXY` too low | Measure it: "Trusted proxies (`TRUST_PROXY`)" |
| QR sign-in: phone says "Approved", computer stays waiting | The computer cannot reach `/api/auth/qr/claim` | Its network tab; it asks every 2 seconds even without the socket |
| `/qr` or another app address answers 404 | Requests are not reaching Nginx's fallback | The terminator must forward every path to `web` |
| `/api/…` answers 502 after the API container was replaced outside Compose | Nginx still has the old container's address | `docker compose -f infra/docker/compose.yml restart web` |

## Logs and alerts

The API writes one JSON record per line to stdout and stderr: `time`, `level`, `env`,
`service`, `event`, `msg`, `requestId` and safe fields (README, "Logs, request IDs, errors and
metrics"). Render keeps them in the service's Logs tab; a log drain can forward them. Nginx
passes its `$request_id` to the API as `X-Request-Id`, so one ID follows a request through both.

Suggested alerts, once a log drain or monitor is chosen:
- any `error.reported`;
- `job.failed` for the same job three times in a row (`consecutiveFailures` in the metrics);
- `notes.save_failed`;
- `realtime.publish_failed`;
- `attachments.delete_failed` repeating for one attachment;
- readiness failing for more than a minute;
- with Redis configured: `redis.stalled`, `rate_limit.redis_unavailable` (email-sending routes
  answer 503 until it clears), `realtime.redis_adapter_degraded` and `quota.give_failed`;
  `redis` other than `connected` in `/api/health/ready` for more than a minute.

No provider is configured. Adding one (Sentry or similar) needs an approved package or account,
and plugs into `useErrorProvider` (server/src/services/errorReporter.js).

## Pipeline

1. **Any pull request, or a push to `main`** → `ci.yml`, four jobs:
   - **Backend tests** with coverage (Jest, in-memory MongoDB; no secret needed).
   - **Client production build,** checking that the mock backend is not in the bundle.
   - **Cypress against the mock backend** (`tests/e2e`).
   - **Docker images and production startup,** after the first two pass:
     1. Both images are built, and the API image starts in production mode against a throwaway
        MongoDB until `/api/health/ready` answers.
     2. A safe incoming `X-Request-Id` comes back unchanged.
     3. `/api/health/metrics` answers 401 without the token and 200 with it.
     4. Every log line is JSON with `time`, `level`, `env`, `service` and `event`, and the run's
        JWT secret, metrics token and email key appear nowhere in the logs.
     5. `nginx -t` passes on the web image's rendered template.
     6. The web image serves the app and its health check, and replaces a client-sent
        `X-Request-Id` with its own.
     7. Through Nginx: `/qr`, `/login` and `/b/…` get the app; `/api/…` gets the API's own answers;
        Socket.io's long-polling handshake and a WebSocket upgrade (101) work on `/socket.io/`; a
        body over 1 MB is refused (413).
     8. The images: the API runs as a non-root user on the pinned Node, with no `.env` file and no
        tests; the web image has no mock backend and no `.env` file.
     9. The Compose stack (`local-mongo` profile) starts and every service becomes healthy; the one
        origin serves `/api/health/ready`, `/qr` and Socket.io; after the API is recreated, Nginx
        still reaches it. The stack is removed at the end, and its logs are shown on failure.

     Before the builds, `docker compose config` renders `infra/docker/compose.yml` with
     placeholder settings (with and without `local-mongo`), checks that only the public addresses
     go into the web build, and checks that each required setting stops Compose, by name, when
     missing.
2. **CI green on a push to `main`** → `deploy.yml` deploys **staging**, then checks
   `/api/health/ready` and the app's page.
3. **Production** → run `deploy.yml` by hand with `production`, through the `production` GitHub
   environment, which must require a reviewer (a GitHub setting).

**Only a tested commit is deployed.** Render's deploy hooks deploy the head of `main` as it is when
they are called; they cannot name a commit. So `deploy.yml` first checks two things:
- CI succeeded for the commit;
- that commit is still the head of `main`.

If `main` has moved on, an automatic run skips the deploy, because the newer commit's own CI run
deploys it, and a manual run refuses and says why. A few seconds can pass between that check and
Render fetching the head, so pushes to `main` should go through pull requests.

**Set in GitHub, not in the repository:**
- branch protection on `main`: pull requests only, with the four CI jobs required;
- a required reviewer on the `production` environment;
- for each environment, the secrets `RENDER_API_DEPLOY_HOOK` and `RENDER_WEB_DEPLOY_HOOK` and the
  variables `API_URL` and `PUBLIC_URL`.

**Follow-up, not in CI yet:** the browser tests against the real backend (`tests/e2e-real`, run
with `node tests/e2e-real/run.mjs`) run locally only, by the technical lead's decision. Adding
them later needs a CI job that starts the in-memory MongoDB, the API, the stand-in Cloudinary and
Vite, as `run.mjs` does.

## First deployment checklist

Nothing below has been done yet.

1. **Code:** the release is merged to `main` through a pull request, and the four CI jobs pass
   (the `images` job checks the Compose file, builds both images, starts the API in production
   mode, and checks Nginx: `nginx -t`, routing, Socket.io and the body limit).
2. **Domain and TLS:** a domain or subdomain for `PUBLIC_URL`; a TLS terminator in front of
   `web:8080` with a valid certificate, http redirected to https, WebSocket upgrades passed.
3. **Services:** an Atlas database (network access for the server only), Resend with a verified
   sender domain, Cloudinary (all three settings), and Redis: one instance for staging and another
   for production, `REDIS_URL` set on each API service and checked ("Redis on Render").
4. **Settings** on the host, never in Git: the table in "Settings". `TRUST_PROXY` measured ("Trusted
   proxies"). Generate `JWT_ACCESS_SECRET` and `METRICS_TOKEN` fresh for each environment.
5. **Indexes:** `createSearchIndexes.js --dry-run`, then `--write` with Mimansa's agreement.
6. **Start:** `docker compose … config --quiet`, then `up -d --build`; `api` and `web` healthy.
7. **Smoke checks** from outside, at `PUBLIC_URL`:
   - `/api/health/ready` answers 200 with `"database":"connected"`;
   - `/`, `/login` and `/qr` load the app, and so does a made-up path (no Nginx 404);
   - sign up (the verification email arrives), verify, log in, reload: still signed in;
   - open a board in two browsers: a card moved in one appears in the other at once;
   - the browser's network tab shows a WebSocket on `/socket.io/`;
   - log in on two devices, and from one sign out "other sessions": the other is signed out.
8. **QR sign-in on real phones:** the next section.
9. **Monitoring:** an uptime check on `/api/health/ready`; the alerts in "Logs and alerts".
10. **Rollback** rehearsed once on staging (below).

## QR sign-in on real phones

Do this on the deployed address over https, once with an **iPhone (Safari)** and once with an
**Android phone (Chrome)**, the phone signed in to SyncSpace in that browser beforehand (log in
on the phone, close the tab, open SyncSpace again: still signed in).

1. On a computer, open `PUBLIC_URL/login` → **Sign in with a QR code**. A code, a countdown and a
   two-digit number appear.
2. Scan the code with the phone's **camera app** and open the link. It opens `/qr` in the
   browser: "Sign in on another device?", your own name and email, the computer's browser and
   operating system, its network address and the time. The address bar no longer shows the
   code. The computer now says it was scanned.
3. Pick the number the computer shows. The phone says "Approved"; within about 2 seconds the
   computer opens SyncSpace, signed in as you.
4. **Reload the computer's page:** still signed in (the cookie is first-party). Settings →
   sessions on the phone lists the computer as a new session.
5. **Failures, each with a fresh code:**
   - a wrong number: the phone says the sign-in was cancelled, and the computer says it was
     denied or cancelled;
   - **Deny** on the phone: the computer says so; nothing is signed in;
   - wait 90 seconds without scanning: the computer says the code expired and offers a new one;
   - scan, then press **Back to email and password** on the computer before approving: the phone
     cannot approve it any more;
   - after a successful sign-in, scan the same code again: refused;
   - scan with a phone signed in to a different account after the first phone scanned it:
     refused.
6. **Phone not signed in:** scanning sends the phone to log in first, then back to the request.
7. **Reloading the computer's page** while a code is shown cancels it (a new one appears).
8. **Idle logout unchanged:** a computer signed in by QR is signed out after 20 minutes without
   activity, as after a password log-in.
9. Check the API logs for the run: no QR token, browser secret, cookie or access token appears
   in them.

## Rollback

**On Render:** Render keeps every previous deploy. If a deploy fails its health check, Render keeps serving
the previous one; the smoke check in `deploy.yml` then fails and says so.

To roll back a deploy that is live but wrong:
1. Render dashboard → the service → **Events** → the last good deploy → **Rollback**. Do this for
   the API and the web service. Note the commit it points at.
2. Revert the bad change on `main` with a pull request, so the next deploy does not bring it back.
3. Re-run `deploy.yml` for the environment once the revert has passed CI.

Rollback has **not been rehearsed** yet: do it once on staging (deploy a commit that fails
readiness on purpose, check traffic stays on the old deploy; then roll back a healthy deploy by
hand) and note the times here.

**With Docker Compose** (one server):
1. Before each update, tag the running images: `docker tag syncspace-api:latest syncspace-api:previous`
   and the same for `syncspace-web` (Compose names them `syncspace-api` and `syncspace-web`).
2. To go back, either:
   - **the tagged images** (fastest): `docker tag syncspace-api:previous syncspace-api:latest`,
     the same for `syncspace-web`, then `docker compose -f infra/docker/compose.yml up -d --no-build`;
   - or **the last good commit:** `git checkout <commit>`, then
     `docker compose -f infra/docker/compose.yml up -d --build`. Without `--build`, Compose would
     keep running the newer images.

   Check `ps` shows `api` and `web` healthy, and `/api/health/ready` answers 200.
3. A release that changed data in MongoDB is not undone by this: check the pull request for data
   changes before rolling back, and restore from the Atlas backup only with Mimansa.

## Database indexes

Mongoose still builds declared indexes when the server starts (`autoIndex` is not turned off), in
production too. The search text indexes (`card_search`, `comment_search`, `note_search`) are
created as a separate step instead, before the code that needs them is deployed:
1. `node src/jobs/createSearchIndexes.js --dry-run` (from `server/`) lists each one as present,
   missing or different.
2. `--write` creates only the missing ones, and never drops or changes an index.

Mimansa and Manish have reviewed the script. Run it against staging or production only with
their go-ahead. Whether to turn off `autoIndex` in production is still Mimansa's decision.

## Monitoring (current state)

- **In place:**
  - structured JSON logs to stdout and stderr, including one `http.request` record per request;
  - request IDs, forwarded by Nginx;
  - one `error.reported` record per unexpected error;
  - the token-protected `GET /api/health/metrics`.

  See "Logs and alerts" above and the README section "Logs, request IDs, errors and metrics".
- **Not yet in place:**
  - a log drain or monitor, and the alerts listed above;
  - an external uptime check on `/api/health/ready` of each environment, using Render's own
    notifications or a free uptime service, alerting the team. This is the minimum before the
    demo;
  - an error-reporting provider, which needs approval.

## Scaling beyond one API instance

**Run one API instance.** Running several is not supported yet. What exists and what is
missing (details: README, "Redis: connection, real-time and limits"; plan: `docs/redis-plan.md`):

- **Built (Redis Phase B), used only when `REDIS_URL` is set:**
  - one shared Redis connection per instance (`server/src/config/redis.js`). It retries without
    end, detects a stalled connection and replaces it, and is closed during shutdown after
    Socket.io;
  - the Socket.io Redis Streams adapter for the main namespace (`server/src/realtime/redisAdapter.js`),
    so board events and notifications reach every instance;
  - rate limits shared through Redis (`server/src/middleware/rateLimiter.js`). The email-sending
    ones answer 503 while Redis is configured but unavailable; the others fall back to per-instance
    counts;
  - email protections: per account for sign-up, verification and reset emails, per workspace, the
    invitation resend wait, and assignment and mention caps. Account emails are sent in the
    background after the answer, from memory, not a durable queue: a deploy or restart can lose one
    that hasn't gone out yet, and the person can ask again.
- **Not built:**
  - presence and live notes shared between instances (`server/src/realtime/presence.js`,
    `notes.js`, `services/noteDocs.js`). The `/notes` namespace keeps the in-memory adapter;
  - WebSocket-only transport (decision 6). Long-polling needs sticky sessions with several
    instances;
  - a Redis service in CI, and a Redis resource in `render.yaml` (it declares `REDIS_URL` on both
    API services, but defines no Redis: "Redis on Render"). `infra/docker/compose.yml` passes
    `REDIS_URL` through but runs no Redis of its own.

**Render Redis / Key Value: NOT YET VALIDATED.** Redis is approved as a requirement (Manish), but
nothing has been created on Render yet; creating the instances, and choosing their plan and cost,
is a separate step. New Render Key Value instances run Valkey 8, which SyncSpace has not been
tested against. Before relying on it, check what "Redis on Render" lists: the pending decisions,
the version and Lua support, the connection method and TLS, the memory policy and the connection
limit. Only a local Redis 7.0.15 has been tested.

**Connections.** Each API instance opens three Redis connections when `REDIS_URL` is set:
- the shared client;
- two the Socket.io adapter makes from it, a stream reader and a subscriber.

During a reconnect a replaced connection may overlap briefly. Size the Key Value plan's connection
limit for three per instance, plus headroom. There is no pool: one shared client serves every
request.

**Keys and environments.** Keys are prefixed `syncspace:<NODE_ENV>:`, and staging also runs with
`NODE_ENV=production`. The adapter's stream `syncspace:socket.io` and its channels have no
environment in their names. **So staging and production need separate Redis instances.**

**During an outage:**
- the API keeps working;
- readiness stays 200;
- sign-up, password reset, verification resend and invitations answer 503;
- other limits count per instance;
- real-time events reach only each instance's own sockets.

It recovers by itself when Redis is back.

**Known limitation.** The adapter's own two connections are not covered by the stalled-connection
check: on a connection that silently dies, delivery between instances can pause until TCP gives up.

**Redis 7.0 note.** node-redis 5.10.0 sends `CLIENT SETINFO` (a Redis 7.2 command) on every
connection and ignores the error. On Redis 7.0 this shows as two `ERR` replies per connection in
Redis's error statistics; it is not a failed application command.

The due-date reminder job and the attachment cleanup job are already safe with several
instances.
