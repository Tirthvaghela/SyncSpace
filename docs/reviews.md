# Reviews and approvals

What each owner has reviewed or approved, as reported to the technical lead (Tirth). An entry
is added only once the owner has confirmed it; anything not listed here is still pending.

## Live notes (Phase N)

| Owner | Scope | Status | Issues raised |
| --- | --- | --- | --- |
| Priyanka | Notes UI and frontend integration (`client/src/features/notes`, `services/realtime/noteSession.js`, mocks) | Reviewed, confirmed | None |
| Mimansa | `Note`, `NoteUpdate` and `NoteSnapshot` models and indexes | Reviewed, confirmed | None |
| Aadarsh | Owns and reviewed `server/src/services/noteDocs.js` and `server/src/realtime/notes.js`, and the changes to `io.js`, `revoke.js` and `membership.js` | Reviewed, confirmed | None |
| Manish | Persistence and multi-instance behaviour, real-browser CI integration (`tests/e2e-real/run.mjs`), npm audit advisories | Reviewed, confirmed | None |

## File attachments

| Owner | Scope | Status | Issues raised |
| --- | --- | --- | --- |
| Mimansa | `Attachment` model, indexes, deletion lifecycle (pending → ready → deleting) and the cleanup job | Design approved before implementation; implementation reviewed, confirmed | None |
| Priyanka | API contract and the card's Files section: upload progress, previews, error handling | Contract agreed before implementation; implementation reviewed, confirmed | None |
| Aadarsh | `attachment:created` and `attachment:deleted` board events and board versions | Design agreed before implementation; implementation reviewed, confirmed | None |
| Manish | `render.yaml`, `docs/deployment.md`, Cloudinary settings | Reviewed, confirmed | None |

The Cloudinary secrets a deployment needs are exactly `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET`: all three or none, set on the host and never committed.

**Real Cloudinary check:** still pending. `server/tests/external/cloudinary.live.mjs` has not been run, because no credentials are configured on the development machine (checked 2026-12-04, without reading their values). The automated tests use a stand-in Cloudinary.

## Notes in search (Phase 20)

| Owner | Scope | Status |
| --- | --- | --- |
| Mimansa | `note_search` text index on `Note` (`{ workspace, title, text }`); no backfill | Approved before implementation |
| Priyanka | `type=notes` contract, the palette's Notes group, navigation, loading and error states, the search mock with an opaque bound cursor | Contract agreed before implementation; implementation reviewed, confirmed, no issues |
| Manish and Mimansa | `jobs/searchIndexes.js` and `jobs/createSearchIndexes.js`: only missing approved indexes are created, the dry run writes nothing, production indexes are not left to server start | Reviewed and confirmed by both. Not yet run against staging or production |

## Logging, monitoring and error reporting (Phase 21)

| Owner | Scope | Status |
| --- | --- | --- |
| Manish | Monitoring approach: structured logs to stdout, token-protected `GET /api/health/metrics`, a provider-ready error-reporting hook, no external service | Approved before implementation |
| Manish | `LOG_LEVEL`, `LOG_FORMAT`, `METRICS_TOKEN`; morgan replaced; Nginx forwarding `X-Request-Id` | Agreed before implementation; implementation reviewed and approved in Phase 22 (below) |

## Phase 22: Manish's review of the observability work, and CI readiness

**Scope reviewed by Manish:**
- the Phase 21 files: `utils/logger.js`, `utils/metrics.js`, `config/monitoring.js`, `middleware/requestContext.js`, `services/errorReporter.js`, `jobs/recordedRun.js`, `app.js`, `lifecycle.js` and `server.js`;
- `infra/nginx/default.conf.template`, `render.yaml` and `docs/deployment.md`;
- the logger and metrics hooks in Tirth's and Aadarsh's files.

**Corrections reviewed with it,** found by the technical lead's assistant while verifying before the review:

| # | Finding | Risk | Correction |
| --- | --- | --- | --- |
| 1 | Database error messages quote values: a duplicate key named the person's email, a failed cast repeated raw input. They reached `error.reported` records | Personal data in logs | Scrubbed: `dup key: { [redacted] }`, `for value [redacted]`, email addresses as `[email]` (masked ones kept) |
| 2 | Nothing listened for `error` on stdout or stderr | A closed log pipe (EPIPE) would end the process | Listeners added: the log lines are lost, never the server |
| 3 | An unhandled promise rejection was reported and the server kept running | Work failed half-way on an unexpected path; in-memory state (open notes, presence, rooms, timers) may be inconsistent | Reported, then a clean shutdown with exit 1, as for an uncaught exception (Node's own default) |
| 4 | The CI image job did not check logs, request IDs, metrics or the Nginx configuration explicitly | Regressions would only be found after deploying | CI now checks JSON log lines and that no secret appears in them, `X-Request-Id`, metrics 401/200, `nginx -t`, and that Nginx replaces a client-sent request ID |
| 5 | `deploy.yml` called Render's deploy hooks, which deploy the head of `main`, without checking that head was the commit that passed CI; a manual run checked nothing | A newer, untested commit could be deployed | Deploys only when the head of `main` passed CI; after an automatic run a newer head is skipped (its own CI run deploys it), and a manual run refuses |

**Status:** reviewed and approved by Manish, with no further findings.

## Commit readiness for the first pull request

**Decided by the technical lead:**
- `SyncSpace.html` stays out of the repository (now in `.gitignore`).
- `client/src/lib/featureFlags.js` is left out of the commit and not restored.
- The real-backend browser tests stay out of CI for now (follow-up in `docs/deployment.md`).
- `CLAUDE.md` and `docs/deployment.md` were corrected.

| Owner | Item | Status |
| --- | --- | --- |
| Manish | Final `server/.env.example`: add `TRUST_PROXY` (required in production) and the optional reminder, logging and metrics settings; correct the Resend comment; remove `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_USER` and `EMAIL_PASSWORD` (nothing reads them). `REDIS_URL` stays, documented as a planned setting: Redis is a project requirement (`docs/redis-plan.md`). **Manish decided:** an empty `REDIS_URL=` under the comment "Planned (project requirement): Redis adapter so several API instances share real-time traffic. Not read yet; leave empty." Applied together with the rest of the template once he confirms it. The full proposed text was drafted for his confirmation on 2026-12-04 | **Confirmed 2026-12-04, as reported by the technical lead. The owner's own wording wasn't recorded here.** Whether he authorised applying the text wasn't relayed, so it isn't applied yet |
| Priyanka | Working-tree `client/.env.example` (`VITE_API_URL`, `VITE_SOCKET_URL`, commented `VITE_USE_MOCKS`; the staged copy still lists removed feature flags) | **Confirmed 2026-12-04, as reported by the technical lead. The owner's own wording wasn't recorded here.** |
| Priyanka | React ^18.3.1 instead of 19.3.1: the reason, and a compatibility confirmation. Every React-dependent package also supports React 19 | **Confirmed 2026-12-04, as reported by the technical lead. The owner's own wording wasn't recorded here.** Her reason for React 18 wasn't relayed, so it isn't recorded |
| Technical lead | Removing the unused `morgan` dependency: one line in `server/package.json`, and five packages out of the lockfile (`morgan`, `basic-auth`, `on-headers`, and morgan's own copies of `debug` and `ms`) | **Approved and applied** |
| Priyanka | React compatibility facts checked on 2026-12-04, for her confirmation:<ul><li>React 18.3.1 and react-dom 18.3.1 are installed;</li><li>every React-dependent package accepts React 18, including react-router-dom 7.18.7 (`>=18`), zustand 5 (`>=18`) and @tiptap/react 3.35.1;</li><li>`client/src` uses no React 19-only API;</li><li>`npm ls` is clean</li></ul> | **Confirmed 2026-12-04, as reported by the technical lead. The owner's own wording wasn't recorded here** (it covers React 18 and the working-copy `client/package.json`) |

## Project scope: Redis and Cloudinary

**Decided by the technical lead:** Redis and Cloudinary are both project requirements; neither is dropped.
- **Redis:** planned, not built. `docs/redis-plan.md` is the separate implementation phase. Until its multi-instance tests pass, the API runs as one instance.
- **Cloudinary:** implemented through its REST API. The check against a real account is still outstanding. Its three settings stay documented.

`CLAUDE.md`, `README.md` and `docs/deployment.md` now describe both this way.
