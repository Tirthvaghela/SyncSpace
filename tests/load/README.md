# Load and real-time latency tests

Owner: Manish (DevOps), with Aadarsh (real-time). One script, `realtimeLatency.mjs`, using only
the server's existing dependencies (no k6 or Artillery: neither speaks Socket.io's protocol out
of the box, and both would be new tools).

## What it measures

N people (default 50) sign in and keep a Socket.io connection in the same board, as the board
page does. Some of them edit cards (`PATCH /api/cards/:id`). For every edit it records the time
from sending the request until **each other person's socket** receives the matching
`card:updated`, matched by `clientMutationId`. That is the proposal's "real-time update under
300 ms": one person changes something, everyone else sees it. It also checks that every
expected update arrived.

It starts its own in-memory MongoDB and the normal API through the scratch launcher
(`server/tests/scratch/startScratchServer.js`, which accepts only the throwaway database
`syncspace-presence-scratch`), seeds the people directly, and removes everything at the end.
Each simulated person signs in from their own made-up client address (`X-Forwarded-For` with
`TRUST_PROXY=1`), so per-address rate limits count them separately, as for real people.

```bash
# from the repository root, after `npm ci` in server/
node tests/load/realtimeLatency.mjs                     # 50 people, 60 s, 5 edits/s by 5 editors
USERS=50 DURATION_S=120 EDITS_PER_S=20 EDITORS=10 node tests/load/realtimeLatency.mjs --out result.json
```

It exits with 1 if the 95th percentile is 300 ms or more, an update went missing, a request
failed or someone could not join.

## Results (4 Dec 2026)

Windows 11 laptop, Node 22.14.0, clients and server on the same machine (no network latency
between them; they share its CPU). MongoDB 8.2.6 in memory, standalone.

| Run | People | Connected | Edits | Updates expected / received | Edit → others' screens p50 / p95 / p99 / max | PATCH p50 / p95 |
| --- | --- | --- | --- | --- | --- | --- |
| 60 s, 5 edits/s, 5 editors | 50 | 50, 0 join failures | 296 (~4.9/s), 0 errors | 14,504 / 14,504 (100%) | 16.5 / 20.3 / 22.1 / 25.9 ms | 12.9 / 15.3 ms |
| 120 s, 10 editors (20/s asked, ~16/s reached) | 50 | 50, 0 join failures | 1,926, 0 errors | 94,374 / 94,374 (100%) | 15.0 / 20.2 / 36.4 / 71.1 ms | 11.8 / 15.1 ms |

**Within the 300 ms target, locally.** What this does not show yet:
- **Network.** Real users add their round trip (tens to a few hundred ms) and the hosting
  platform's proxy. Run it against **staging** before the demo; that needs the people seeded in
  the staging database, so it is a separate, approved step.
- **Atlas.** Writes here go to an in-memory standalone MongoDB; Atlas adds network time to every
  write and uses transactions.
- **One server.** Every person is on one API instance (the supported setup until Redis).
- **Pacing.** The script waits between edits on one timer, so asked-for rates above ~15/s are
  reached only approximately; the table shows the rate actually reached.
