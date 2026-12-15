# Redis-backed real-time scaling: implementation plan

**Status (2026-12-10):** Phase A approved on 2026-12-04 (section 3). Phase B is built on
`feature/redis-phase-b` (not committed yet) and checked against a real Redis 7.0.15: see section 6.
The rest of phase C (presence, live notes, transport) and phases D to F are not started; phase C's
shared rate-limit store was done in Phase B. A project requirement from the original proposal.
**Owners:** Aadarsh (real-time), Manish (infrastructure), with Tirth (rate limits).
**Until it is built and its multi-instance tests pass,** the API runs as **one instance**, and
multi-instance real-time is not claimed anywhere.

Phase B's code is in place: the shared connection, the Socket.io Streams adapter, rate limits
shared through Redis, and the email protections (section 6). Every Render service, and any
spending, still needs Manish's estimate and Tirth's separate approval.

## 1. What is single-instance today

The Socket.io Redis adapter alone does not make the API safe with several instances. These parts
keep state in one process, or look only at the sockets of one process:

| Part | Where | Today | Needed with several instances |
| --- | --- | --- | --- |
| Board events, notifications, revocation | `realtime/publish.js`, `membership.js`, `revoke.js` | `io.in(room).fetchSockets()` and `disconnectSockets()` | Correct once the adapter is installed: both reach every instance's sockets. To be proved by tests |
| Presence | `realtime/presence.js` | Per-process `Map` of workspaces and tabs; snapshots read that map | A shared design: each instance publishes its tabs' entries through the adapter, and a snapshot asks every instance (`serverSideEmit` with acknowledgement), or presence moves to Redis with expiry |
| Live notes: open documents | `services/noteDocs.js` (`open`, `loading`) | One in-memory Yjs document per note per process. Edits go out through the note's room | Every instance holding the note must apply every edit, or each note must be served by one instance only. Saving stays safe either way, because of the version check and merge |
| Live notes: access changes and deletion | `realtime/notes.js` (`nsp.sockets.values()`) | Scans the local process's sockets only | Use `fetchSockets()` on the namespace or room, so remote sockets are reached |
| Rate limits | `middleware/rateLimiter.js` | Counts per process | A shared store (the `rate-limit-redis` store for `express-rate-limit`) |
| Transports | client `io()` calls | Default transports: HTTP long-polling first, then WebSocket | Polling needs sticky sessions across instances. Either the platform provides them, or the client and server use WebSocket only (`transports: ['websocket']`) |
| Token expiry timers | `realtime/io.js` | One per socket, in that socket's process | No change: each socket's timer lives where the socket is |

The due-date reminder job and the attachment cleanup job are already safe with several instances:
they lease work in MongoDB.

## 2. Phases

**A. Decisions, before any code** (Aadarsh, Manish, technical lead):
1. **Adapter:**
   - `@socket.io/redis-streams-adapter`: messages survive short Redis or network interruptions. The stated preference;
   - `@socket.io/redis-adapter` (pub/sub): simpler; messages sent during a disconnection are lost.
2. **Redis client:** `redis` (node-redis), or `ioredis`.
3. **Live notes:** every instance applies every edit, or one instance owns each note (routing by note, or forwarding through the adapter).
4. **Presence:** messages through the adapter, or state in Redis with expiry.
5. **Transports:** sticky sessions, or WebSocket only. Check whether Render web services offer sticky sessions (not verified yet); if they don't, use WebSocket only.
6. **Hosting:** a Render Key Value (Redis-compatible) instance per environment, its plan and cost, TLS (`rediss://`), and staging kept separate from production.
7. **Tests:** how they get a real Redis. A CI service container; locally Docker, or an approved development package. See phase E.

**B. Adapter and connection lifecycle** (Aadarsh, Manish):
- **`REDIS_URL`:** read and checked at startup (`config/redis.js`), with messages that never show the URL. In production, multi-instance mode needs it; without it the server runs as one instance and logs so.
- **Startup:** connect the publishing and subscribing clients before listening. Report the state in the metrics and logs (`redis.connected`, `redis.reconnects`, `redis.errors`).
- **Shutdown:** after Socket.io closes and open notes are saved, quit the Redis clients within the existing shutdown window.
- **Readiness:** the database stays the only readiness dependency. A Redis outage degrades real-time only, so it must never cause a restart loop. It is reported in the metrics and logs.

**C. Multi-instance correctness** (Aadarsh, Tirth):
- Presence, live notes and access changes, by the designs chosen in phase A.
- `fetchSockets()` wherever code scans local sockets today.
- The shared rate-limit store.

**D. Deployment** (Manish):
- **`render.yaml`:** a Key Value service per environment, with `REDIS_URL` from its connection string (`fromService`, never written in the file).
- **Local Docker stack:** a Redis service in `infra/docker/compose.yml`.
- **CI:** a Redis service container.
- **`docs/deployment.md`:** connection limits, TLS, what an outage does, and the scaling settings.
- **Templates:** `REDIS_URL` in both `server/.env.example` and `render.yaml`, documented as required for several instances.

**E. Tests that must pass before multi-instance support is claimed:**
- **Setup:** two API instances (two HTTP servers with Socket.io) on one real Redis and one MongoDB, with clients connected to different instances.
- **Board events and notifications:** a change made through instance A reaches a socket on instance B, in order and with its version.
- **Revocation:** logout, password reset, removal and unsharing done through A end or update sockets on B. The same holds for open notes.
- **Presence:** a tab on A sees a tab on B arrive, move and leave, with no ghosts after a disconnect or a restart.
- **Live notes:** two editors on different instances converge. Saving through two instances loses nothing, and a reconnect resynchronises.
- **Rate limits:** requests spread over both instances count together.
- **Failure handling:**
  - Redis stopped: REST keeps working, real-time degrades without crashing, and the logs and metrics say so;
  - Redis back: instances reconnect and real-time resumes;
  - an instance killed: its sockets move to the other one and recover.
- **The existing single-instance suites** still pass, with and without `REDIS_URL`.

**F. Load check:** `tests/load/realtimeLatency.mjs` against two instances behind a load balancer, keeping the 300 ms target.

## 3. Phase A decision record

The recommendations behind each decision are on the Phase A approvals page. A decision counts
as approved only when **every** named owner has answered. Until then it stays pending, whatever
the other owners said.

### Tirth's approved decisions (2026-12-04)

| # | Decision | Exactly what is approved |
| --- | --- | --- |
| T1 | Adapter package | `@socket.io/redis-streams-adapter`, exactly **0.3.1** (the latest published; peer `socket.io-adapter` ^2.5.4, and 2.5.9 is installed) |
| T2 | Redis client package | `redis`, exactly **5.10.0**: the only published 5.10 release, so the latest 5.10 patch (published 2025-11-19; Node 18 or newer). The adapter's own development setup uses `~5.10.0` |
| T3 | Rate-limit store package | `rate-limit-redis`, exactly **6.0.2** (the latest published; peer `express-rate-limit` 8.6.0 or newer, and 8.7.5 is installed) |
| T4 | Email-sending limits during a Redis outage | They **fail closed**: requests get HTTP 503 instead of falling back to weaker per-instance counts |
| T5 | Redis for tests | A local Redis for development, and a Redis service in CI |

Verified on 2026-12-04:
- **Versions:** checked against the npm registry.
- **Two-instance test:** the three packages together passed against a local Redis 7.0.15:
  - two Socket.io 4.8.4 instances, 8 of 8 checks;
  - the rate-limit store, with shared counts, key prefixes and expiry.
- **Added in Phase B** (2026-12-05): all three are in `server/package.json` and its lockfile, pinned
  exactly.

### Decision status

**Approved on 2026-12-04.** All five team members approved the Phase A decisions: Tirth
Vaghela, Mimansa Narendra Patle, Priyanka Awachar, Aadarsh Tripathi and Manish Sunil Chaudhari.
Each decision is approved as recommended on the approvals page, by its named owners. No
individual comments were recorded.

| # | Decision | Owner(s) | Status |
| --- | --- | --- | --- |
| 1 | Redis adapter and client: Streams adapter with node-redis at the versions in T1 and T2. Connection State Recovery off | Aadarsh, Manish | Approved 2026-12-04 |
| 2 | Board events and notifications: fan-out to every instance, with each instance delivering to its own sockets | Aadarsh | Approved 2026-12-04 |
| 3 | Presence: a key per tab with an expiry, and an atomic sweep | Aadarsh | Approved 2026-12-04 |
| 4 | Live notes: MongoDB as the source of truth, with catch-up, and deletion and revocation messages backed by a periodic re-check (proposed 60 s) | Aadarsh | Approved 2026-12-04 |
| 5 | Shared rate limits: `rate-limit-redis` 6.0.2 with a key prefix per limiter. During a Redis outage, the email-sending limits refuse with a 503 (T4) and the others fall back to per-instance counts | Tirth, Manish | Approved 2026-12-04 |
| 6 | Transport: WebSocket only, on the client and the server | Priyanka, Aadarsh, Manish | Approved 2026-12-04 |
| 7 | Local Redis, and a Redis service in CI (T5) | Manish, Tirth | Approved 2026-12-04 |
| 8 | Render infrastructure: one Key Value instance per environment, and paid compute with at least two instances for production | Manish, Tirth | Approved 2026-12-04, **as architecture only**. No Render resource may be created and no money spent until Manish's cost estimate and Tirth's separate spending approval |
| 9 | New dependencies at exact versions | Tirth | Approved 2026-12-04 (T1–T3) |

### Authorisations from Tirth (2026-12-04)

- **Installing the packages:** the three approved packages may be added to the server project at
  exactly the versions in T1–T3.
- **Phase B:** the Redis integration is authorised. It starts once Tirth has confirmed the branch
  decision.
- **Existing work:** all existing team work and the current Git state are kept.

**Still protected:**
- `.env`, `.env.example`, `SyncSpace.html` and `client/src`;
- Render resources and spending.

## 4. Open questions

**Settled on 2026-12-06** (Tirth): all three limiters below count as email-sending, and fail closed;
a limit per address was added to them (section 6). That limit was later replaced by quotas per
account (H1, section 6).

**For Tirth, before phase C1 (rate limits), as it was asked:**
- **Which limiters count as email-sending.** The approvals page said "the two email-sending
  limits", but three limiters send email:

  | Limiter | Routes |
  | --- | --- |
  | `authLimits.email` | `/verify/resend`, `/forgot-password` |
  | `authLimits.signup` | `/signup`: every signup sends a verification email, or an "already registered" email |
  | `inviteLimit` | `/invites` and `/invitations/:id/resend` in `workspaceRoutes.js` |

  Recommendation: all three.

**For Aadarsh, before phase C3 (live notes):**
- **The access re-check interval:** decision 4 proposed 60 s. Confirm it or set another value.

**Verification, settled at the phase gates:**
- **Valkey 8:** does it work with the Streams adapter and the Lua sweep? Only Redis 7.0.15 has
  been tested. Phase B exit gate.
- **Adapter after a read error:** the adapter retries straight away. Under node-redis 5.10.0 it
  recovered after a Redis restart, after its stream readers were killed, and after an 8 s outage
  (section 6). An outage of minutes, and a connection that dies silently, are still untested.
- **Render Key Value** (phase D, Manish):
  - the `connectionString` syntax, and what `ipAllowList` means for internal-only access;
  - whether internal connections use TLS;
  - the connection limit, because two Render pages disagree.

**Outside the Redis decisions:**
- **A `ws` advisory:** high severity, in `ws` versions below 8.23.0. The project reaches `ws`
  8.21.3 through `socket.io-client` (`server/package-lock.json`, through `engine.io-client`; and
  `client/package-lock.json`). None of the three approved packages brings it in. The fix belongs
  to the `socket.io-client` owners and isn't part of this work.

## 5. Phase B gate

**Before Phase B code starts:**

| Condition | Owner | Status |
| --- | --- | --- |
| Exact package versions approved | Tirth | Done (T1–T3) |
| A local Redis to develop and test against | Tirth | Done: Redis 7.0.15 in WSL Ubuntu 24.04, on localhost only |
| Decisions 1–9 approved | All owners | Done, 2026-12-04 |
| Permission to add the three packages to `server/package.json` and the lockfile | Tirth | Done, 2026-12-04 |
| Phase B authorised | Tirth | Done, 2026-12-04 |
| The Phase B branch decision | Tirth | Done, 2026-12-05: `feature/redis-phase-b`, made from `005f156` with the uncommitted work carried along. See below and section 6 |

**Why the branch needed settling first** (checked 2026-12-04, kept as the record):
- **Current state:** `feature/frontend-core` at `005f156`, with 387 status entries. 101 files are
  staged, and 272 are untracked.
- **Phase B's files aren't in any commit:**
  - `server/src/realtime/io.js`, `server/src/lifecycle.js`, `server/src/utils/metrics.js` and
    `server/src/services/noteDocs.js` are untracked;
  - `server/package.json` and its lockfile already hold the uncommitted Morgan removal.
- **A new branch made now** (`git switch -c`) would only carry the same uncommitted files along.
  Phase B's edits would then mix with the first-pull-request changes in the same files, and those
  can't be split cleanly afterwards.
- **A separate worktree made from `005f156`** wouldn't contain the code that Phase B changes.

**So Phase B can only be kept separate** if the current first-pull-request work is committed on
`feature/frontend-core` first. That commit needs Tirth's authorisation. Three of its confirmations are
still pending, separate from the Redis decisions:
- Manish: `server/.env.example`;
- Priyanka: `client/.env.example`;
- Priyanka: the reason for React 18. `feature/redis-phase-b` would then branch from that commit.

**Before Phase B counts as done:**
- **Existing suites:** every one passes both without `REDIS_URL` and with it set to a real Redis.
- **Configuration:** `REDIS_URL` is read and checked at startup. No message, log line or metric
  shows it.
- **Startup and shutdown:**
  - the Redis clients connect before the server listens;
  - they quit within the existing shutdown window;
  - without `REDIS_URL`, the server runs as one instance and logs that it does.
- **Outages:**
  - a Redis outage never fails readiness or causes a restart loop;
  - it shows in the metrics and the logs;
  - after a Redis restart, broadcasts resume, with nothing crashing.
- **Valkey smoke test:**
  - The approvals page planned it on a staging Key Value instance. That requires the Render part
    of decision 8: even the free tier needs someone to log in to Render and create it.
  - **Alternative:** run Valkey 8 locally, which needs separate approval.
- **Scope:** no rate-limit, presence, live-notes or transport behaviour changes. Those are phase C.

Status of each item: section 6.

Until phase E passes, SyncSpace supports one API instance only.

## 6. Phase B outcome (2026-12-10)

**Where it is.** On branch `feature/redis-phase-b`, made on 2026-12-05 from `005f156` with
`git switch -c`. As section 5 warned, the first-pull-request work came along uncommitted, so Phase B's
changes sit beside it in the same working tree and staged index. Nothing is committed yet.

**Built:**

| Part | Files | What it does |
| --- | --- | --- |
| Packages | `server/package.json`, `server/package-lock.json` | `redis` 5.10.0, `@socket.io/redis-streams-adapter` 0.3.1 and `rate-limit-redis` 6.0.2, pinned exactly (T1–T3) |
| Connection | `server/src/config/redis.js`, `server/src/server.js` | See the notes below the table |
| Socket.io adapter | `server/src/realtime/redisAdapter.js`, `io.js` | Main namespace only. Installed when Redis connects, then or later, and connected sockets keep their rooms. `/notes` stays in memory |
| Shared rate limits | `server/src/middleware/rateLimiter.js`, `authRateLimits.js`, the route files | Decision 5. The three email-sending limiters fail closed (503); the others fall back to per-instance counts |
| Email protections | `server/src/services/auth/authService.js`, `server/src/services/rateQuotas.js`, `invitationService.js`, `notificationEmail.js` | Approved by Tirth on 2026-12-06; the per-address limit was replaced by quotas per account (H1). See the notes below the table |

**Connection, in more detail:**
- optional: without `REDIS_URL`, everything stays in one process;
- startup waits at most 10 s, then goes on and keeps retrying;
- retries without end, from 250 ms up to 10 s apart;
- commands time out after 1 s. A failed `PING` check then replaces a stalled connection on the same
  client object. The queue holds at most 1,000 commands;
- the status is reported in readiness (never deciding it) and in the metrics;
- closed after Socket.io during shutdown.

**Email protections, in more detail:**
- account emails, per account id, taken just before sending: password reset 3 an hour,
  verification 3 an hour, the "already registered" email 1 an hour. Over a quota, or with Redis
  configured but unavailable, the email is skipped and the answer stays the same. Without Redis
  the quota is kept in memory. The earlier limit of 3 an hour per address, keyed by an HMAC, was
  removed (H1). Details: README.md, "Account emails and links";
- 60 invitation emails an hour per workspace, counted per address emailed;
- a 10-minute wait before resending an invitation, kept in MongoDB;
- assignment and mention caps: one per recipient, card and type every 10 minutes, and 30 per
  recipient an hour;
- quota units go back only to the store and window that took them.

**Deviations from this plan:**
- **Scope.** Section 5 limited Phase B to the adapter and connection ("no rate-limit, presence,
  live-notes or transport behaviour changes. Those are phase C"). The shared rate-limit store, a
  phase C item, and the email protections were done in Phase B, at Tirth's direction.
- **Connecting before listening.** Phase B said to "connect the publishing and subscribing clients
  before listening". Only the shared client connects before the server listens. The adapter's two
  connections are made when Socket.io attaches, just after.
- **Which limiters count as email-sending** (section 4) is settled: sign-up, password reset and
  resend, and invitations, plus the limit per address. Tirth approved this on 2026-12-06. The limit
  per address was later replaced by quotas per account (H1), which skip the email instead of
  refusing the request.

**Phase B exit criteria** (section 5):

| Criterion | Status |
| --- | --- |
| Every existing suite passes without `REDIS_URL` and with a real Redis | **Partly.** Without: 97 suites, 1,950 of 1,950 (Redis behaviour tested with stand-ins); after H1, 98 suites, 1,970 of 1,970. The suites have not been run against a real Redis; instead, 25 integration checks against Redis 7.0.15 passed (below) |
| `REDIS_URL` read and checked at startup, and never shown | Done. Tests check logs, errors and health responses |
| The clients connect before the server listens and quit within the shutdown window; without `REDIS_URL`, the server logs that it runs as one instance | Done for the shared client; the adapter's connections are made after listening. Closing gets 3 s, then the connection is cut. The log reads `Redis: off (no REDIS_URL); running as one instance.` |
| An outage never fails readiness, shows in the metrics and logs, and broadcasts resume after it | Done. Against a real Redis, an 8 s outage and killed connections recovered without a restart |
| Valkey smoke test | **Not done.** It needs Render, or a local Valkey, which needs separate approval |
| Scope | Exceeded; see Deviations |

**Checked against a real Redis (2026-12-10).** 25 of 25 checks passed:
- **Target:** a local Redis 7.0.15 on `127.0.0.1:6379`;
- **Data:** an empty database used only for the run, holding only that run's keys, deleted afterwards.

The checks:
- **The quota Lua scripts** (take and give back):
  - the hash fields, and window ids taken from `TIME`;
  - TTLs;
  - concurrency: 25 takes allowed exactly up to the limit;
  - partial, duplicate and concurrent gives;
  - window expiry, and gives into the wrong window.
- **`rate-limit-redis` 6.0.2 with `redis` 5.10.0:** one counter shared by two independent clients.
- **The Streams adapter** between two instances, each with its own client:
  - events in both directions;
  - delivery resumed after the stream readers and the shared client were killed (`CLIENT KILL`).
- **An 8 s outage** (`CLIENT PAUSE ... ALL`):
  - email routes answered 503 in about 2 s;
  - a card edit and a comment answered 200, their emails sent under memory caps;
  - health and readiness answered 200;
  - the client replaced its connection and recovered on its own;
  - counting in Redis and adapter delivery then resumed.

The checks ran from a script outside the repository.

**Observed:** Redis 7.0 answers `ERR unknown subcommand 'SETINFO'` twice per connection.
node-redis 5.10.0 sends `CLIENT SETINFO` (a Redis 7.2 command) and ignores the error, so this is not
an application failure.

**Not covered against a real Redis:**
- board events delivered between instances through `fetchSockets()` (`realtime/publish.js`). The
  checks covered room broadcasts (`io.to(room).emit`);
- the per-account email quotas (H1), added after this run. They use the same quota scripts under
  new names, and are tested only with stand-ins and the memory store.

**Still open:**
- **Phase C** (Aadarsh, Priyanka, Tirth):
  - presence (decision 3);
  - live notes (decision 4; Aadarsh still has to confirm the access re-check interval);
  - `fetchSockets()` in `realtime/notes.js`;
  - WebSocket-only transport (decision 6, on both the client and the server).
- **Phase D** (Manish):
  - Redis in `infra/docker/compose.yml`;
  - a Redis service in CI;
  - `render.yaml` and a Render Key Value instance per environment. Decision 8 needs Manish's estimate
    and Tirth's spending approval. **Render Key Value compatibility is not yet validated.**
- **Phases E and F:** the two-instance tests (section 2) and the load check.
- **The adapter's own two connections** are not covered by the stalled-connection check.
- **Valkey 8 compatibility.**
- **From the email-protection audit:**
  - **H1 (fixed):** anyone could block an address for an hour, using its per-address limit. Now:
    quotas per account, taken just before sending and skipped silently when used up; reset links
    last 60 minutes and verification links 24 hours; up to three live links per account and kind,
    all ended by a successful reset or verification; sign-up keeps the account when the email
    fails. What remains: a stranger can still use up an account's hourly quota (earlier links keep
    working), the background email work is not durable and is lost if the server stops, and the
    answers are not strictly constant-time. Details: README.md, "Account emails and links";
  - **M1** (decision needed): the resend wait depends on the 7-day invitation expiry.
- **Client work** (Priyanka): countdowns for the new 409 and 429 answers, and the mock backend's
  equivalents.
- **Text in protected files that is now out of date:**
  - `server/.env.example` still describes `REDIS_URL` as "Not read yet; leave empty" (needs Manish);
  - the Monitoring page still shows Redis as "Not set up". It is hard-coded in
    `client/src/features/monitoring/MonitoringPage.jsx` (client code, Priyanka).
