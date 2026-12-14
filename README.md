# SyncSpace

**Real-Time Collaboration Platform (Project Management + Live Docs)**

A platform combining project management boards with live collaborative documents, planned as a 25-day major project by Weintern Team 3 (MERN + DevOps).

## Team

| Member | Responsibility |
| --- | --- |
| Tirth Vaghela | Backend APIs and Authentication |
| Priyanka Awachar | Frontend: Boards and Drag-and-Drop UI |
| Aadarsh Tripathi | Real-Time Features and Live Notes |
| Mimansa Narendra Patle | Database Design, Search and Testing |
| Manish Sunil Chaudhari | DevOps: Docker, CI/CD and Monitoring |

## Technology Stack

### In use

- **Frontend:** React 18 + Vite + JavaScript, React Router 7, Axios, React Hook Form + Zod, Lucide, date-fns
- **Styling:** Tailwind CSS v4
- **State management:** Zustand
- **Drag and drop:** dnd-kit, with TanStack Virtual for long lists
- **Rich text editor:** TipTap (card descriptions)
- **Real-time client:** Socket.io client (the mock stands in for the server in mock mode)
- **Backend:** Node.js + Express + JavaScript (ES modules)
- **Database:** MongoDB + Mongoose
- **Real-time server:** Socket.io
- **Collaboration:** Yjs with TipTap's collaboration extensions (live notes)
- **Observability:** structured JSON logs, request IDs, a token-protected metrics endpoint (no external service)
- **Cache and scaling:** Redis, optional (`REDIS_URL`): shared rate limits and email protections, and the Socket.io Redis Streams adapter. Checked against a real Redis 7.0.15; see [Redis: connection, real-time and limits](#redis-connection-real-time-and-limits)
- **Backend testing:** Jest + Supertest, in-memory MongoDB
- **End-to-end testing:** Cypress, against the mock backend and against the real backend
- **Load testing:** a Node.js Socket.io script (`tests/load`), in place of k6, which does not speak Socket.io's protocol

### Implemented, awaiting external verification

- **File storage:** Cloudinary, through its REST API without an SDK. Card attachments are built and tested against a stand-in Cloudinary. A run against a real Cloudinary account (`server/tests/external/cloudinary.live.mjs`, with `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET`) is still outstanding.

### Configured, not yet run on a real platform

- **Hosted database:** MongoDB Atlas (the code is tested against MongoDB 8 in memory, standalone and replica set)
- **Deployment:** Render (`render.yaml`)
- **DevOps:** Docker, GitHub Actions and Nginx (`infra/`, `.github/workflows/`)

### Planned (project requirements not built yet)

- **Running several API instances:** the Redis connection, shared rate limits and the Socket.io adapter are built (see [Redis: connection, real-time and limits](#redis-connection-real-time-and-limits)), but presence and live notes are not shared between instances yet, WebSocket-only transport is not built, and Redis on Render is not set up or tested. Until then the API runs as **one instance**, and multi-instance real-time is not supported.

## Getting Started

### Requirements

- Node.js 22.12+ (22.x), 24.x, or 26+. The backend also runs on 20.19+, but the frontend's Cypress tests do not
- npm

### Install dependencies

Run from the project root:

```shell
npm --prefix server ci
npm --prefix client ci
```

### Set up the environment

Create your local environment files from the templates, again from the project root.

Windows (PowerShell):

```powershell
Copy-Item server/.env.example server/.env
Copy-Item client/.env.example client/.env
```

macOS or Linux:

```bash
cp server/.env.example server/.env
cp client/.env.example client/.env
```

The frontend uses mock data in development; see [Mock mode and the real API](#mock-mode-and-the-real-api). Never commit real `.env` files.

The server needs these values in `server/.env`. It refuses to start without the required ones.

| Variable | Required | Purpose |
| --- | --- | --- |
| `NODE_ENV` | **Yes** | Exactly `development` on your machine (as in `.env.example`) or `production` when deployed; tests use `test`. Missing, empty or any other value (such as `Production` or `staging`) stops the server: it is never guessed. `production` turns on secure cookies and always sends real email; `development` sends real email only when `RESEND_API_KEY` and `EMAIL_FROM` are both set; only `development` serves `GET /api/dev/emails` |
| `PORT` | No (default `5000`) | Port the API listens on |
| `CLIENT_URL` | **Yes** | The frontend's exact origin, such as `http://localhost:5173`. Used for CORS, the cross-site check on cookie routes and links in emails. In production it must be `https`, because emailed links carry sign-in tokens |
| `TRUST_PROXY` | **In production** | How many proxies (load balancers) sit in front of the API: a whole number from `0` to `10`, such as `1`. The client's address, which rate limits count by, is read from `X-Forwarded-For` only that many hops back, so an address a client writes into the header itself is never believed. `0` (the default outside production) ignores the header. Only a number is accepted; `true` would believe any header. The deployment decides the value. Not in `server/.env.example` yet |
| `MONGODB_URI` | **Yes** | MongoDB connection string. Use a development database locally, never production |
| `JWT_ACCESS_SECRET` | **Yes** | At least 32 random characters. Generate one with `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"` |
| `ACCESS_TOKEN_EXPIRES_IN` | No (default `15m`) | Access token lifetime, such as `15m` |
| `REFRESH_TOKEN_EXPIRES_IN` | No (default `7d`) | Refresh cookie lifetime, such as `7d` |
| `RESEND_API_KEY` | **In production** | [Resend](https://resend.com) API key. Without it the production server does not start. In development, optional: set together with `EMAIL_FROM` to send real emails |
| `REDIS_URL` | No | Redis connection string (`redis://` or `rediss://` for TLS), such as `redis://127.0.0.1:6379` for a local Redis. Empty: no Redis, everything in this process's memory, one instance. Set but unusable: the server refuses to start. See [Redis: connection, real-time and limits](#redis-connection-real-time-and-limits) |
| `EMAIL_FROM` | **In production** | Sender, such as `SyncSpace <no-reply@your-domain>`; it must contain an address. The domain must be verified in Resend, which the server cannot check (a gmail.com or other webmail address cannot be). Set it once only: dotenv keeps the last of two lines with the same name, even a blank one |

In development, emails go through Resend when `RESEND_API_KEY` and `EMAIL_FROM` are both set, and are then not kept in the outbox. Otherwise they are never sent: open `GET http://localhost:5000/api/dev/emails` to see them, links included. On start the server logs which of the two it does, naming any missing setting but never a value; with both set, a sender that is not an address stops it. Tests always keep emails in memory, whatever is set. Restart the server after changing `server/.env`: nodemon does not watch it. That route exists only when `NODE_ENV` is exactly `development`; in production, in tests and with any other setting it answers 404, and the server does not start without a valid `NODE_ENV`.

In production the server refuses to start, with a message that names the setting but never its value, when `NODE_ENV`, `CLIENT_URL` (https), `TRUST_PROXY`, `JWT_ACCESS_SECRET`, `MONGODB_URI`, `RESEND_API_KEY` or `EMAIL_FROM` is missing or unusable: without email nobody could verify an account, reset a password or receive an invitation. Development and tests need neither email setting. Links in emails are `CLIENT_URL` followed by the page's path, with any trailing slash of `CLIENT_URL` removed (a base path such as `https://example.org/syncspace` is kept). The refresh cookie is then `HttpOnly`, `Secure` and `SameSite=None`, sent only to `/api/auth`. `REDIS_URL` is planned, for the Redis adapter that will let several instances share real-time traffic (a project requirement; see [Technology Stack](#technology-stack)). Nothing reads it yet. The `CLOUDINARY_*` values turn on file attachments when all three are set, and the server refuses to start with only some of them (see [Attachments](#attachments-files-on-cards)). The `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_USER` and `EMAIL_PASSWORD` values are left over from an earlier SMTP plan and are not used.

### Start the applications

Use two terminals, both starting at the project root.

Backend:

```shell
cd server
npm run dev
```

The API runs at `http://localhost:5000`. Check it at `http://localhost:5000/api/health`.

Frontend:

```shell
cd client
npm run dev
```

The app runs at `http://localhost:5173`.

### Other commands

| Folder | Command | Purpose |
| --- | --- | --- |
| `server/` | `npm start` | Run the backend without automatic restarts |
| `client/` | `npm run build` | Create a production build (needs the API URLs, see below) |
| `client/` | `npm run build:mock` | Create a demo build that uses mock data |
| `client/` | `npm run preview` | Serve the production build locally |

## Frontend

### Mock mode and the real API

| Command | Backend used | Needs `VITE_API_URL` and `VITE_SOCKET_URL` |
| --- | --- | --- |
| `npm run dev` | Mock, unless `VITE_USE_MOCKS=false` | Only with `VITE_USE_MOCKS=false` |
| `npm run build` | Always the real API | Yes. The build fails if either is missing or is not an http(s) URL |
| `npm run build:mock` | Mock | No. For demos only; never deploy it |

`VITE_USE_MOCKS` only affects `npm run dev`, and must be `true` or `false`. A production build ignores it, so a leftover `.env` or `.env.local` cannot switch a deployment to mock data. Frontend variables are public in the browser: never put secrets in them.

Components only call `src/services`. In mock mode, the Axios adapter and the socket are replaced by `src/mocks`; a real build leaves that code out entirely. The real API has only been tried against a throwaway test server, because the SyncSpace API does not exist yet.

In mock mode:

- You start signed in as Mimansa. Other accounts are `tirth@`, `priyanka@`, `aadarsh@` and `manish@team3.dev`. The shared demo password is `syncspace-demo`.
- Data lives in this browser's local storage, so tabs share it. "Reset mock data" in the developer panel restores the seed.
- Signing in as a different person signs out the other tabs, as it would with the real session cookie.
- The developer panel (bottom left, `npm run dev` only) sets role, connection and latency, rejects the next move, and simulates teammates.
- "Today" is fixed at December 1, 2026 to match the seed data.
- No email is sent. After signing up, resending the link or asking for a password reset, open `/verify?token=verify-<email>` or `/reset/reset-<email>` directly; later links for the same account end in `~2`, `~3` and so on. `/invite/demo-invite` works at any time.
- Account emails follow the real server's rules (see [Account emails and links](#account-emails-and-links)): links are issued only by those requests, last 60 minutes (reset) or 24 hours (verification), up to three per account stay valid, and the same per-account quotas apply; the per-IP limits are counted per browser. The mock answers at once instead of in the background, and can only simulate a certain delivery failure (`emailDelivery: 'fail'` in `src/mocks/control.js`), not an uncertain one.

### Folder structure (`client/src`)

| Folder | Purpose |
| --- | --- |
| `app/` | Router, providers, route guards |
| `components/` | Shared UI kit, `<Can>`, live region |
| `features/` | One folder per feature |
| `services/api/` | REST calls, with silent token refresh |
| `services/socket/` | Socket connection and event names |
| `services/realtime/` | Presence, the outbox of unsent writes, reconnecting |
| `stores/` | Zustand stores |
| `lib/` | Permissions, dates, card positions, ids, announcements |
| `mocks/` | Mock database, REST handlers, socket and teammate simulator |
| `styles/` | Design tokens and global styles |

Older empty folders from the first setup (`layouts/`, `pages/`, `routes/`, `store/`, `hooks/`, `utils/`) are not used.

## API and Socket Contract

The frontend is written against this contract. **Client requirements** describe what the frontend sends and depends on today. The mock backend in `client/src/mocks` implements them, which shows the client works, not how the real server will behave. **Open decisions** are for Tirth and Aadarsh to settle before building the server.

### Client requirements: REST

Base URL `VITE_API_URL`. Every request sends cookies (`withCredentials`) and, once signed in, `Authorization: Bearer <access token>`.

Successful responses are `{ "success": true, "message": string, "data": … }`, and the client reads `data`. Errors are `{ "success": false, "message": string, "data"?: … }` with a 4xx or 5xx status. The client shows `message` to people, so it must be readable.

| Status | What the client does |
| --- | --- |
| 401 | Calls `POST /auth/refresh` once (shared by all waiting requests), then repeats the request. If the refresh also returns 401, the tab signs out |
| 403, 404 on a board, card or list | Undoes the optimistic change and reloads the board. If that is refused too, the board is hidden |
| 409 | Undoes the change and shows `message` |
| 429 on log-in | Reads `data.retryAfter` (seconds) and counts down |
| 503 on sign-up, forgot password or resend | Shows `message`: Redis is configured but unavailable, so the limits can't be checked and nothing was created or sent. A failed email never causes it (see [Account emails and links](#account-emails-and-links)) |
| 403 on log-in with `data.unverified: true` | Opens the "verify your email" page |
| Other 4xx and 5xx | Undoes the change and shows `message` |
| No response (network) | Keeps the write and sends it again later, with the same `clientMutationId` |

| Method and path | Body | `data` in the response |
| --- | --- | --- |
| `POST /auth/refresh` | none (refresh cookie) | `{ accessToken, user }` |
| `POST /auth/login` | `{ email, password }` | `{ accessToken, user }` |
| `POST /auth/signup` | `{ name, email, password }` | `{ email }` with 201, also when the email already has an account |
| `POST /auth/logout` | none | `null` |
| `POST /auth/forgot` (alias `/auth/forgot-password`) | `{ email }` | `null`, whether or not the account exists |
| `POST /auth/verify` (alias `/auth/verify-email`) | `{ token }` | `{ accessToken, user }`, or 410 for a used or expired link |
| `POST /auth/verify/resend` | `{ email }` | `null`, whether or not the account exists |
| `POST /auth/reset` (alias `/auth/reset-password`) | `{ token, password }` | `null`, or 410 for a used or expired link |
| `GET /auth/me` | | `user`. Not called by the frontend yet |
| `GET /invites/:token` | | `{ email, role, expiresAt, workspace: { name, badge }, inviter }` |
| `POST /invites/:token/accept` | | `null` |
| `POST /invites/:token/decline` | | `null` |
| `GET /workspace` | | `{ workspace, role, members }`. Without a workspace the server answers `{ workspace: null, role: null, members: [] }` (the mock answers `null`; the frontend treats both as no workspace) |
| `POST /workspaces` | `{ name, slug }` | the workspace, with 201. See [Creating a workspace](#creating-a-workspace-post-apiworkspaces) |
| `POST /workspace/invites` | `{ invites: [{ email, role }] }` | `{ sent, invitations }`. See [Inviting people](#inviting-people-post-apiworkspaceinvites) |
| `GET /workspace/invitations` | | `{ invitations }`. See [Pending invitations](#pending-invitations-list-resend-and-revoke-apiworkspaceinvitations) |
| `POST /workspace/invitations/:id/resend` | `{ clientMutationId }` | `{ invitation }`, with a new link emailed |
| `DELETE /workspace/invitations/:id` | `{ clientMutationId }` | `{ invitation }`, revoked |
| `PATCH /workspace/members/:userId` | `{ role, clientMutationId }` | `{ member }`. Called by the Members screen. See [Members](#members-patch-and-delete-apiworkspacemembersuserid) |
| `DELETE /workspace/members/:userId` | `{ clientMutationId }` | `null`. Called by the Members screen and "Leave workspace" |
| `GET /activity` | | up to 12 activity entries, newest first, `{ id, userId, boardId, cardId, text, createdAt }`. Implemented: read-only, from boards the person may open. Entries are written by card changes, see [Activity and notifications](#activity-and-notifications) |
| `POST /access-requests` | `{ page }` | `null`. See [Access requests](#access-requests-post-apiaccess-requests) |
| `GET /boards` | | boards, each with `counts: { total, done, review, progress }`. See [Boards](#boards-post-apiboards-and-reads) |
| `POST /boards` | `{ name, template }` | the board, with 201. See [Boards](#boards-post-apiboards-and-reads) |
| `GET /boards/:id` | | `{ board, lists, cards }`. See [Boards](#boards-post-apiboards-and-reads) |
| `POST /boards/:id/template` | `{ template }` | `null`. Implemented: owners, admins and members; replaces every list of a board with no cards by the template's lists (`sprint`, `bugs`, `content`, `blank`) and raises the board version by one. 400 unknown template or other field, 403 viewer, 404 board not in the active workspace, 409 "This board already has cards." |
| `POST /boards/:id/lists` | `{ id, name, clientMutationId }` | `{ list, version }` |
| `GET /boards/:id/viewers` | | `{ viewers }`. Called by the board's Share dialog. See [Sharing a board](#sharing-a-board-with-viewers-apiboardsidviewers) |
| `PUT /boards/:id/viewers/:userId` | `{ clientMutationId }` | `{ viewers }`. Called by the Share dialog, as above |
| `DELETE /boards/:id/viewers/:userId` | `{ clientMutationId }` | `{ viewers }`. Called by the Share dialog, as above |
| `PATCH /lists/:id` | `{ name?, archived?, clientMutationId }` | `{ list, version }` |
| `GET /cards/mine` | | cards, each with `doneListId`. Implemented: the person's assigned cards on boards they may open, in the card shape of `GET /boards/:id` |
| `POST /boards/:id/cards` | `{ listId, title, position, clientMutationId }` | `{ card, version }`. See [Cards](#cards-post-apiboardsidcards-and-patch-apicardsid) |
| `PATCH /cards/:id` | `{ changes, clientMutationId }` | `{ card, version }`. See [Cards](#cards-post-apiboardsidcards-and-patch-apicardsid) |
| `PATCH /cards/:id/move` | `{ listId, position, clientMutationId }` | `{ card, version }`. See [Cards](#cards-post-apiboardsidcards-and-patch-apicardsid) |
| `DELETE /cards/:id` | `{ clientMutationId }` | `{ version }`. See [Cards](#cards-post-apiboardsidcards-and-patch-apicardsid) |
| `GET /cards/:id/activity` | | up to 20 activity entries, newest first, in the shape of `GET /activity`. Implemented: `:id` is the display id; the card must exist and its board must be one the person may open (a Viewer only when shared). 401 without a session, 403 for a Viewer the board is not shared with, 404 for an unknown, malformed, deleted or other-workspace card. No paging, as in the mock |
| `GET /cards/:id/comments` | | comments, oldest first. See [Comments](#comments-apicardsidcomments-and-apicommentsid) |
| `POST /cards/:id/comments` | `{ id, text, reply, clientMutationId }` | `{ comment, mentioned, version }`. See [Comments](#comments-apicardsidcomments-and-apicommentsid) |
| `PATCH /comments/:id` | `{ text, clientMutationId }` | `{ comment, mentioned, version }`. See [Comments](#comments-apicardsidcomments-and-apicommentsid) |
| `DELETE /comments/:id` | `{ clientMutationId }` | `{ version }`. See [Comments](#comments-apicardsidcomments-and-apicommentsid) |
| `GET /notifications` | | notifications, newest first, at most 100: `{ id, userId, type, actorId, boardId, cardId, text, quote, createdAt, read }`. Implemented, read-only: only the person's own, and a notification about a board only while they may open it. Assignment notifications are created by card edits, see [Activity and notifications](#activity-and-notifications) |
| `PATCH /notifications/:id` | `{ read }` | the notification, in the shape of `GET /notifications`. Implemented: verified accounts; `read` must be a boolean and the only field. 404 "Notification not found." for someone else's, one about a board the person can no longer open, an unknown id or a malformed one |
| `POST /notifications/read-all` | | `null`. Implemented: verified accounts; marks read every notification `GET /notifications` would show the person; any body is ignored |
| `GET /notifications/preferences` | | preferences. See [Notification preferences](#notification-preferences-get-and-put-apinotificationspreferences) |
| `PUT /notifications/preferences` | preferences | preferences, as saved. See [Notification preferences](#notification-preferences-get-and-put-apinotificationspreferences) |

The first path of each auth route is canonical; the aliases run the same handler, validation and rate limit. Sign-up, forgot password and resend never reveal whether an email has an account: once the input is valid they answer the same way, and the work that depends on the account happens afterwards (see [Account emails and links](#account-emails-and-links)).

`changes` may contain `title`, `description` (HTML), `priority` (`low`, `medium`, `high`, `urgent`), `dueDate` (`YYYY-MM-DD` or `null`), `labels`, `assigneeIds` and `checklist`. `mentioned` lists the user ids that were mentioned and may open the board; the client only says "X was notified" for those.

Fields the client reads beyond the obvious ones:

| Object | Fields |
| --- | --- |
| user / member | `id`, `name`, `firstName`, `initials`, `email`, `color`; members also `role` |
| board | `id`, `name`, `startDate`, `endDate`, `version`, `sharedWithGuests` |
| list | `id`, `boardId`, `name`, `position`, `archived`, `stage` (`progress`, `review`, `done` or none), `collapsed` (default only) |
| card | the card fields, plus `version`, `done` (in a `done` list) and `commentCount` |
| comment | `id`, `cardId`, `authorId`, `createdAt`, `text`, `reply`, `edited` |
| notification | `id`, `userId`, `type` (`mention`, `assignment`, `due`, `comment`, `role`), `actorId`, `boardId`, `cardId`, `text`, `quote`, `createdAt`, `read` |
| preferences | `{ [type]: { inApp, email } }` for the same five types |

### Account emails and links

Sign-up, verification and password-reset emails (`server/src/services/auth/authService.js`). This replaced the earlier limit of 3 emails an hour per address (H1, see [Redis: connection, real-time and limits](#redis-connection-real-time-and-limits)).

- **Answer first, work afterwards.** `POST /auth/signup` (201 `{ email }`), `/auth/forgot` and `/auth/verify/resend` (200 `null`) answer as soon as the input is valid. Finding the account, hashing the password, counting, issuing the link and sending happen afterwards, in the background, so the answer is the same for existing and unknown accounts and doesn't wait for that work.
  - Invalid input is a 400 before anything else, the same for every address.
  - This is not strict constant time: the background work runs on the same server, so heavy work can slow later answers in general.
- **Quotas per account.** Each email counts against its account's own quota, taken just before it is sent:

  | Email | Quota |
  | --- | --- |
  | Password reset | 3 per account per hour |
  | Verification | 3 per account per hour |
  | "Already registered" (sign-up with an address that has an account) | 1 per account per hour |

  - **Key:** the account id, never the address. Addresses without an account count nothing.
  - **Over a quota:** the email is skipped and the answer doesn't change, so it reveals neither the account nor the quota. The skip is logged with the account id and reason only, and counted. A stranger can use up an account's quota, but never gets the owner's own requests refused or voids links already sent.
  - **Where counted:** in Redis when connected (`syncspace:<NODE_ENV>:quota:account-email-<kind>:<account id>`), in memory when Redis is not configured.
  - **Redis configured but unavailable:** the quota fails closed, so the email isn't sent, and the answer stays the same. Such a request usually gets the per-IP limiter's 503 first (below); the quota matters when Redis fails after the answer.
  - **Per-IP limits are unchanged:** sign-up 10 an hour, forgot password and resend 5 in 15 minutes, verifying and resetting 20 in 15 minutes.
- **Links.**
  - Reset links last **60 minutes**, verification links **24 hours**.
  - Each is a random token, sent only in the email; only its SHA-256 hash is stored. A link is single-use: it is deleted atomically when used. A used, expired or unknown link answers 410.
  - **Up to three live links** per account and kind. A new one removes only the oldest beyond three, so earlier links keep working until they expire or one is used. Links issued at the same moment are safe: once all requests finish, at most three remain.
  - A successful **reset** ends every reset link, every sign-in and the login lock. A successful **verification** ends every verification link. Changing the password in Settings also ends reset links.
- **When the email fails.**
  - Sign-up **keeps the account**. The person can ask for another verification email from the verify page (logging in to an unverified account opens it).
  - **Certain failure** (the provider was never reached, or refused the email with a 4xx): the quota unit is given back and the unsent link deleted.
  - **Uncertain failure** (a timeout, a broken connection, a provider 5xx): the email may have arrived, so the unit stays used and the link stays valid.
  - Metrics: `auth.email_sent`, `auth.email_skipped` (with `.over-quota` and `.quota-unavailable`), `auth.email_failed`, `auth.email_unknown` and `auth.background_failed`.
- **Not durable.** The background work is held in memory, not in a queue, and shutdown doesn't wait for it. A server that stops before it finishes loses it: the account may not be created, or the email not sent. Asking again is safe.
- **What the app shows** (`client/src/features/auth/AuthPages.jsx`, `TokenPages.jsx`):
  - the same page for existing and unknown accounts. There is no quota error; the only 429 these pages can show is the per-IP "Too many requests. Please try again later.";
  - forgot password: "If an account exists for … check its inbox for a reset link. Reset links work for 60 minutes.", and to use the latest email already received if no new one arrives;
  - verify: "Check … for a verification link"; after a resend, that a new link is on its way if the account still needs verifying, and to use the latest one received if none arrives; an expired link's page says links work for 24 hours and earlier ones keep working;
  - the app must never say that an email was definitely sent.

### Creating a workspace: `POST /api/workspaces`

Implemented in the real server. Onboarding step 1 calls it. It needs `Authorization: Bearer <access token>` for a verified account.

```http
POST /api/workspaces
Content-Type: application/json

{ "name": "Acme Design", "slug": "acme-design" }
```

- `name`: 1 to 60 characters. Spaces are trimmed and runs of whitespace become one space. Control characters are refused.
- `slug`: the workspace URL, up to 40 characters. It is trimmed and lowercased, then must be lowercase letters and numbers in groups joined by single hyphens.
- Other fields (such as `owner`, `badge` or `role`) are ignored. The owner is always the signed-in person.

On success the server creates the workspace, makes the person its `owner` and makes it their active workspace. These three writes are all or nothing: they run in a transaction where the database supports one (a replica set such as Atlas), and otherwise a failed step undoes the earlier ones. The `badge` is up to two characters taken from the name ("Team 3 · Weintern" gives "T3").

| Status | When | Body |
| --- | --- | --- |
| **201** | Created | `{ "success": true, "message": "Workspace created", "data": { "id", "name", "slug", "badge" } }` |
| **200** | The request repeats one that already succeeded: the person owns their active workspace and it has this name and URL. Nothing new is created | `{ "success": true, "message": "OK", "data": <the same workspace> }` |
| 400 | Invalid `name` or `slug`; `message` names the problem, such as "Name your workspace." or "Use lowercase letters, numbers and single hyphens for the workspace URL." | `{ "success": false, "message" }` |
| 401 | No valid access token | `{ "success": false, "message": "Your session has ended. Log in again." }` |
| 403 | The account is not verified | `{ "success": false, "message": "Verify your email before continuing.", "data": { "unverified": true } }` |
| 409 | The URL is used by another workspace, in any letter case | `{ "success": false, "message": "That URL is taken. Try another one." }` |
| 409 | The person already belongs to a workspace. Their active workspace is never replaced | `{ "success": false, "message": "You already belong to a workspace." }` |

`data` contains only these four public fields: no owner, member or user data, and no timestamps. Afterwards `GET /api/workspace` returns the workspace, `role: "owner"` and the person as its only member. The frontend sends this request once per submit: a second submit while one is in flight is ignored.

### Inviting people: `POST /api/workspace/invites`

Implemented in the real server. Onboarding step 2 sends every filled row at once, and the Invite dialog sends one. It needs `Authorization: Bearer <access token>` for a verified account that is an **owner or admin** of its active workspace. The workspace and the inviter always come from the session; any `workspace`, `workspaceId`, `inviter` or `status` in the body is ignored.

```http
POST /api/workspace/invites
Content-Type: application/json

{ "invites": [{ "email": "ada@example.com", "role": "member" }, { "email": "grace@example.com", "role": "viewer" }] }
```

- `invites`: 1 to 20 entries. Each needs `email` (trimmed and lowercased) and `role`: `admin`, `member` or `viewer`. Nobody can be invited as `owner`, and only the owner may invite someone as `admin`: an admin who lists an `admin` entry gets 403 for the whole request, before anything is created or emailed.
- The same address twice with the same role counts once; with different roles the request is refused.
- If any entry is invalid, the whole request is refused and nothing is sent.

Each new invitation gets a random 32-byte token, sent only in the email link (`<CLIENT_URL>/invite/<token>`) and stored only as its SHA-256 hash. It expires after 7 days. The response and the logs never contain the token or its hash. In production, and in development with `RESEND_API_KEY` and `EMAIL_FROM` set, it is sent through Resend; otherwise it goes to the in-memory outbox (`GET /api/dev/emails` in development).

```json
{
  "success": true,
  "message": "Invitations sent",
  "data": {
    "sent": 1,
    "invitations": [
      { "email": "ada@example.com", "role": "member", "status": "invited", "expiresAt": "2026-12-09T10:00:00.000Z" },
      { "email": "mimansa@team3.dev", "role": "member", "status": "already_member" }
    ]
  }
}
```

`sent` counts the emails sent by this request. `invitations` has one result per address, in order:

| `status` | Meaning |
| --- | --- |
| `invited` | A new invitation was created and emailed. Includes `expiresAt` |
| `already_invited` | A pending invitation already exists. Nothing new is created and no second email is sent; `role` and `expiresAt` are the existing invitation's |
| `already_member` | The address belongs to a member of this workspace; `role` is their current role |
| `failed` | The email could not be sent, so no invitation was kept. Sending again is safe |

| Status | When | Body |
| --- | --- | --- |
| **201** | At least one email was sent | `data` as above |
| **200** | Nothing new was sent, for example a repeat of an earlier request | `data` as above, with `sent: 0` |
| 400 | Invalid body, role or address (`message` names it), or the inviter's own address ("You can't invite yourself.") | `{ "success": false, "message" }` |
| 401 | No valid access token | `{ "success": false, "message": "Your session has ended. Log in again." }` |
| 403 | The account is not verified | `{ ..., "message": "Verify your email before continuing.", "data": { "unverified": true } }` |
| 403 | No active workspace, or no longer a member of it | `"Join a workspace first."` |
| 403 | A member or viewer | `"Only owners and admins can invite people."` |
| 403 | An admin inviting anyone as `admin` (checked after "You can't invite yourself.", which stays 400) | `"Only the owner can invite someone as an admin."` |
| 409 | Every address belongs to a member already | `"That person is already a member of this workspace."` (or "Everyone on the list…") |
| 429 | More than 20 requests from one IP in an hour | `"Too many requests. Please try again later."` |
| 429 | The workspace would pass 60 invitation emails in an hour (counted per address emailed, shared with resends) | `"This workspace can send up to 60 invitations an hour. Try again later."`, with `data.retryAfter` (seconds) |
| 503 | No email could be sent, for example when Resend is unreachable or refuses it (the log names the reason, never the token or full address) | `"We couldn't send the invitations. Try again in a few minutes."` |
| 503 | Redis is configured but unavailable, so the limits can't be checked; nothing is created or sent | `"This is temporarily unavailable. Please try again in a minute."` |

- **Accounts stay private.** The server never looks up whether an address has a SyncSpace account. An address with an account that isn't a member is handled exactly like one without; only members of the inviter's own workspace are recognised.
- **Repeats and concurrent requests are safe.** A partial unique index (`workspace` + `email` where `status` is `pending`) allows one pending invitation per workspace and address, even when requests arrive at the same moment.
- **Pending ones can be sent again or revoked.** See [Pending invitations](#pending-invitations-list-resend-and-revoke-apiworkspaceinvitations).
- **What the app shows.** The Invite dialog says "Invited" only for `invited`; for `already_invited` it says no new email was sent. Onboarding lists every address with its result.
- **Old invitations stay unusable.** Expired, revoked, declined and accepted invitations never block a new one and are never reused: the new invitation gets a new token. An expired invitation that MongoDB's TTL job hasn't removed yet is removed first.
- **No transaction needed.** Each invitation is a single document, so it is created atomically. If its email fails, it is deleted again.
- **Limits.** 20 requests an hour per IP, and 60 invitation emails an hour per workspace, taken before anything is created. See [Redis: connection, real-time and limits](#redis-connection-real-time-and-limits).
- **Nothing else changes.** Sending invitations never touches users, workspaces or memberships; that happens only when one is accepted (below).

### Pending invitations: list, resend and revoke (`/api/workspace/invitations`)

Owners and admins of the active workspace (the people who may invite) manage its pending invitations; the Members screen shows them under "Pending invitations", with **Send again** and **Revoke** (which asks first). Each needs a verified sign-in. Members and Viewers get 403 `"Only owners and admins can manage invitations."`. The mock has the same routes.

| Request | Body | Response `data` |
| --- | --- | --- |
| `GET /workspace/invitations` | | `{ invitations }`: the usable ones (pending, not expired), newest first |
| `POST /workspace/invitations/:id/resend` | `{ clientMutationId }` | `{ invitation }` |
| `DELETE /workspace/invitations/:id` | `{ clientMutationId }` | `{ invitation }`, its `status` `"revoked"` |

An invitation is `{ id, email, role, status, expiresAt, invitedAt, inviterId }`. Never the token or its hash.

- **Resend.** A new random token replaces the old one, and only its SHA-256 hash is stored, so the old link stops working at once. Accepting also checks the token's hash when it claims the invitation, so a link replaced while someone was accepting it is refused. The address, workspace, role and inviter stay the same. **The 7 days start again**, as the new email says. The email comes from the original inviter, through the same transport as every other email. It counts towards the same limits as inviting: 20 an hour per IP, and the workspace's 60 invitation emails an hour.
  - A resend waits **10 minutes** after the invitation was last emailed (created or sent again): sooner is 409 `"This invitation was sent less than 10 minutes ago. You can send it again in N minutes."` with `data.retryAfter`, and nothing is sent. A failed email does not start the wait.
  - Of several resends at once, exactly one wins and emails a link; the others get 409 `"This invitation was changed at the same moment. Try again."`.
  - If the email cannot be sent (503 `"We couldn't send the invitation. Try again in a few minutes."`), the previous token and expiry are put back, so the link delivered before keeps working; nothing points at a link nobody received. A revoke that happened meanwhile is kept.
- **Revoke.** One conditional write moves the invitation from pending to revoked, in one all-or-nothing step with its repeat record (a transaction where supported, undone by hand otherwise). Accepting moves it from pending to accepted the same way, so of a revoke and an acceptance at once exactly one succeeds. The link then gets the usual 404, and the address can be invited again.
- **Repeats.** The same `clientMutationId` gets the first answer and does nothing again (no second email). A new request for an invitation that is no longer pending is 409 `"This invitation is no longer pending."` (accepted, declined, revoked or expired); an unknown id, or another workspace's, is 404 `"This invitation does not exist."`.
- **Who.** Owners and admins may resend or revoke pending Member and Viewer invitations of their workspace. **Admin invitations are the owner's**, as only the owner grants or removes the admin role (see [Members](#members-patch-and-delete-apiworkspacemembersuserid)): an admin gets 403 `"Only the owner can send again or revoke an admin invitation."`, but still sees them in the list.
- **Admin invitations an admin sent** (possible before this rule) are never accepted (see Accepting). The owner may revoke one; re-sending it is 409 `"An admin sent this admin invitation, so it can't be accepted. Revoke it and invite them again."` and changes nothing. They are not changed or removed otherwise, and expire after their 7 days as usual.

### Sharing a board with Viewers: `/api/boards/:id/viewers`

A Viewer opens only the boards that list them in `Board.viewers`. Owners, admins and members open every board of the workspace. These routes manage that list. The mock has only one `sharedWithGuests` flag per board and no route for it, and the frontend does not call these yet, so this contract was decided for the server.

- **Who:** owners and admins, as for managing members. Members and Viewers get 403, also for reading the list. Only Viewers of the same workspace can be given a board.
- **`GET /boards/:id/viewers`:** returns `{ viewers }`, the people the board is shared with who are still Viewers, in the order they were added, each shaped like a `GET /workspace` member.
- **`PUT /boards/:id/viewers/:userId`** `{ clientMutationId }`: shares the board and returns `{ viewers }`.
- **`DELETE /boards/:id/viewers/:userId`** `{ clientMutationId }`: stops sharing it and returns `{ viewers }`.
  - The access ends with the Viewer's next request (board, cards, comments, board list). The board and its data stay.
  - Someone left on the list after leaving the workspace can still be taken off it.
- **No-ops:** sharing a board already shared, or revoking one that was not shared, is a 200 that changes and sends nothing. The board's version never changes: its content does not.
- **Errors:**

  | Status | When |
  | --- | --- |
  | 400 "Only viewers can be given access to a board…" | The person is an owner, admin or member |
  | 400 | No `clientMutationId`, or an unknown field |
  | 401 / 403 | No session or an unverified account; 403 "You don't have permission to do that." for anyone but owners and admins, or an actor whose role changed during the request |
  | 404 "This board does not exist or was removed." | An unknown or malformed board, or one in another workspace |
  | 404 "This person is not a member of this workspace." | An unknown person, or one in another workspace |
  | 409 "This person's role changed at the same moment. Try again." | The Viewer was made a member, or removed, while the board was being shared |
  | 409 | A reused `clientMutationId` with another body |

- **Notifications** (type `role`), only if the Viewer's in-app preference for role notifications is on:
  - sharing: "shared &lt;board&gt; with you", about the board;
  - revoking: "removed your access to &lt;board&gt;", about no board, so they can still read it.
- **Live updates**, after the change has committed and only the first time, in this order:
  1. `notification:new` to the Viewer;
  2. `board:shared` `{ boardId, actorId, clientMutationId, board }` or `board:unshared` `{ boardId, actorId, clientMutationId }` to the Viewer's tabs only. `board` is the board as their `GET /boards` shows it, without `counts`.
  3. Their presence is checked again. After revoking, their tabs leave the board's room, the others see them as "Online", and they see the others' places on that board as "Online" too. After sharing, they get the others' full places.
  4. Board events and joins are checked against the list on every send, as before.
- **Repeats.** The same `clientMutationId` and body gets the first answer, while the person may still manage the board.
- **All or nothing.** One transaction where the database supports it, otherwise undone by hand.
  - Sharing also writes the Viewer's membership, so a role change or removal of that Viewer at the same moment runs before or after it, never across it.
  - Without transactions, the share checks the Viewer again after writing the board, while a removal reads the boards after deleting the membership, so one of the two always sees the other.
  - No entry outlives the Viewer.

### Members: `PATCH` and `DELETE /api/workspace/members/:userId`

These change a member's role and remove a member of the signed-in person's active workspace. With your own id, `DELETE` means leaving it. The contract was decided for the server first; the Members screen, "Leave workspace" and the mock now use it.

- **Who may do what:**
  - Owners and admins manage members (`workspace:roles`). An admin manages only members and viewers, and never makes anyone an admin.
  - Only the owner grants or removes the admin role, or removes an admin.
  - These routes never change or remove the owner, and the owner cannot leave. Ownership changes hands only through `POST /api/workspace/owner` (see "Settings" below).
  - Nobody changes their own role. Anyone but the owner may leave.
- **`PATCH`:** `{ role, clientMutationId }`, where `role` is `admin`, `member` or `viewer`. Answers 200 `{ member }`, the member as `GET /workspace` lists them (`id`, `name`, `firstName`, `initials`, `email`, `color`, `role`). The same role again is a success that changes and sends nothing.
- **`DELETE`:** `{ clientMutationId }`. Answers 200 `null`.
  - The account is kept, and so are the person's comments, activity and card assignments.
  - Their membership goes, and so do the boards shared with them as a Viewer.
  - They keep no access: every board and workspace request is checked against the membership, so the same access token gets 403 "Join a workspace first." on the next request. They may start a new workspace.
- **Errors:**

  | Status | When |
  | --- | --- |
  | 400 | A role other than `admin`, `member` or `viewer` (`owner` included), an unknown field, or no `clientMutationId` |
  | 401 / 403 | No session, or an unverified account; 403 "Join a workspace first." without a workspace |
  | 403 "You don't have permission to do that." | A member or viewer acting on someone else, or an actor whose own role changed during the request |
  | 403 | Your own role, the owner (or the owner leaving), or an admin acting on an admin or granting admin |
  | 404 "This person is not a member of this workspace." | An unknown or malformed id, or someone in another workspace |
  | 409 "This member was changed at the same moment. Try again." | Two changes to one member at once: the second to write loses |
  | 409 | A reused `clientMutationId` with another body |

- **Repeats.** The same `clientMutationId` and body gets the first answer without doing or sending anything again, also after the member has gone, while the person may still manage members (leaving needs no workspace).
- **Notifications.** A `role` notification about no board goes to the member: "changed your role to Admin" (or Member, Viewer), or "removed you from <workspace>". It is sent only if their in-app preference for role notifications is on, never to yourself, and not when you leave.
- **Live updates**, after the change has committed and only the first time:
  - `notification:new` to the member first;
  - then to the tabs of every member with the workspace active, `workspace:member-updated` `{ workspaceId, actorId, clientMutationId, member }` or `workspace:member-removed` `{ workspaceId, actorId, clientMutationId, userId }`. The removed person receives the latter too.
- **Access applied at once:**
  - The affected person's open tabs leave every board room they may no longer open (a new Viewer keeps only boards shared with them).
  - When removed, their presence tabs leave the workspace and the others get `left`.
  - Joining a board or updating presence again is refused on the same connection.
- **All or nothing.** The membership change, the shared boards, the notification and the repeat record are written in one transaction where the database supports it, otherwise undone by hand.
  - Each write changes the membership only if its role is still the one checked, so of two changes at once exactly one wins.
  - The actor's own role is checked again inside the write.
  - An undone role change goes back only if nobody has changed the role since.

### Settings: your account, sessions, workspace name and ownership

Phase 4, approved by Tirth, Mimansa and Priyanka. The Settings page (`/settings`) is open to every role and shows sections by permission. The target of every personal route is the signed-in person and their own sign-in, taken from the access token; no request names a user or a sign-in family. Workspace deletion is not built (not approved).

| Route | Who | Body | Answer |
| --- | --- | --- | --- |
| `PATCH /api/auth/me` | anyone signed in and verified | `{ name }` | 200, the public profile (`id`, `name`, `firstName`, `initials`, `email`, `color`) |
| `POST /api/auth/password` | the same | `{ currentPassword, newPassword }` | 200 `{ endedSessions }` |
| `GET /api/auth/sessions` | anyone signed in | none | 200 `{ sessions: [{ id, current, signedInAt, lastActiveAt }] }` |
| `DELETE /api/auth/sessions/:id` | signed in and verified | none | 200 `null` |
| `DELETE /api/auth/sessions` | the same | none | 200 `{ endedSessions }` |
| `PATCH /api/workspace` | owners and admins | `{ name, currentName }` | 200, the workspace `{ id, name, slug, badge }` |
| `POST /api/workspace/owner` | the owner | `{ userId, clientMutationId }` | 200 `{ owner, previousOwner }`, members as `GET /workspace` lists them |

- **Names.** Up to 80 characters, spaces collapsed, and a first word of up to 40 (the account keeps it as `firstName`). Sign-up follows the same rule, so a long single word is a 400 with a message, not a 500. `firstName` and `initials` change with `name`, and the workspace's members get `workspace:member-updated` with the member.
- **Password changes.**
  - The new password follows the sign-up rules and is checked first; the same password again is refused.
  - A wrong current password is a 400 "Your current password is wrong." and counts towards the login lock for that email (five in 15 minutes lock both for 15 minutes: 429).
  - Every other sign-in ends: its refresh token, its access tokens and its real-time connections. This sign-in stays. Outstanding reset links stop working.
  - It shares the login rate limit per IP.
- **Sessions.**
  - One per sign-in, listed with the current one first. `id` is an opaque hash of the sign-in, never its family id.
  - `signedInAt` is recorded at sign-in and carried through every refresh. Sign-ins from before it was recorded fall back to their oldest remaining token. `lastActiveAt` is when the sign-in last started or refreshed its token, so it is accurate to about one access-token lifetime. No browser, device, IP address or location is stored or shown.
  - Ending one: 409 for the current sign-in ("Log out to end it"), 404 for an id that is not one of the person's active sign-ins (someone else's included). "Sign out other sessions" ends every sign-in but this one. Both disconnect the ended sign-ins' sockets at once.
- **Workspace name.**
  - Owners and admins only (403 otherwise; 403 "Join a workspace first." without one). Takes only `name` and `currentName`; the badge, URL and owner cannot be set.
  - Same rules as onboarding. The badge is derived from the name ("Weintern Platform" gives "WP"), and the URL never changes.
  - `currentName` is the name being edited from: a rename by someone else meanwhile is a 409 naming the current name, never silently replaced. The same name again is a success that changes and sends nothing.
  - The role is checked again inside the write.
  - Members with the workspace active get `workspace:updated` `{ workspaceId, actorId, workspace: { id, name, slug, badge } }`; nobody else does.
- **Ownership transfer.**
  - The owner only (403 "Only the workspace owner can transfer ownership."), to an admin of the same workspace: 409 for a member or Viewer, 404 for someone not in the workspace, 400 for yourself. The previous owner becomes an admin.
  - `Workspace.owner`, the owner's membership (owner to admin) and the target's (admin to owner) change together. Each write is conditional on the state just checked, and the transaction checks that exactly one owner remains, the one the workspace names. With a transaction (Atlas) nobody sees the records half-changed; without one, a failed step undoes the earlier ones.
  - Of two transfers, or a transfer and a role change, at the same moment, one wins and the other is refused.
  - Repeats with the same `clientMutationId` and body get the first answer.
  - The new owner gets a `role` notification, "made you the owner of <workspace>". Then every member gets two `workspace:member-updated` events, for the new owner and the previous one.
  - Admin invitations stay valid only while their inviter is the owner, so an admin invitation sent by the previous owner can no longer be accepted after a transfer.

### Invitation links: `GET /api/invites/:token`, decline and accept

Implemented in the real server, as the mock's `inviteFor`, decline and accept (`client/src/mocks/handlers/auth.js`) and the invite page (`client/src/features/auth/TokenPages.jsx`) expect. `:token` is the token from the email link `<CLIENT_URL>/invite/<token>`.

**Someone without an account** chooses "Create one with <address>" on the invite page (the sign-up form starts with that address). The app remembers the page's path, `/invite/<token>`, in this browser (`localStorage`, for at most 7 days), because the verification link is often opened in a new tab. After verifying, "Continue to your invitation" leads back to it; arriving at onboarding instead, they are offered the invitation before creating a workspace of their own. Logging in from the invite page returns there as before. Nothing is accepted automatically and no workspace is created by this: the invitation is checked by the server when the page opens and again on accepting, and only the invited address may accept. The remembered path is forgotten once the invitation is accepted, declined or found invalid. No access or refresh token is ever put in a URL or kept for this. A verification link opened on another device does not know about the invitation; the email link still works there.

**Which links work.**
- **Lookup.** The token must have the shape of the auth tokens. The server hashes it with SHA-256 and looks up only the hash.
- **Usable means** pending, with `expiresAt` strictly later than now. An expired invitation that MongoDB's TTL job hasn't removed yet is already refused.
- **Missing workspace or inviter.** A link whose workspace or inviter no longer exists is refused too.
- **One answer for every refusal.** Malformed, unknown, expired, declined, accepted or revoked links all get the same **404** `"This invitation is no longer valid. Ask for a new one."`, so a response never tells them apart.
- **Secrets.** No response contains the token, its hash or internal fields. Request logs show the route template `/api/invites/:token` and never the referrer (see [Logs, request IDs, errors and metrics](#logs-request-ids-errors-and-metrics)).
- **Rate limit.** All three routes share one limit: 20 requests per IP in 15 minutes, then **429**. It is counted apart from the verification and reset links, so opening invitations never uses up their allowance.

| Request | Sign-in | Answer |
| --- | --- | --- |
| `GET /api/invites/:token` | none | **200** `{ email, role, expiresAt, workspace: { name, badge }, inviter: { id, name, firstName, initials, email, color } }`. Reading changes nothing |
| `POST /api/invites/:token/decline` | none (the link is the proof); any body is ignored | **200** `null`. One atomic update moves the invitation from pending to declined, so of several declines at once exactly one succeeds. A repeat gets the 404, as in the mock |
| `POST /api/invites/:token/accept` | verified account | **200** `null`. Checked in the mock's order, after sign-in: an unusable link is 404, then another account is **403** `"This invitation is for <email>. Log in with that account to accept it."`, then an `admin` invitation the workspace owner did not send is **403** `"This invitation can't make you an admin, because the workspace owner didn't send it. Ask the owner for a new invitation."` (the invitation is left unchanged), then someone who already belongs to any workspace is **409** `"You already belong to a workspace."`. Signed out is 401, and an account no longer verified is 403 `"Verify your email before continuing."` with `data: { unverified: true }`, as on every other write |

**Accepting.**
- **Email match.** The signed-in account's email must equal the invitation's; both are stored lowercase. There is no account switching: the invite page's own "switch account" button logs out.
- **One workspace per person.** Anyone with a membership is refused, even if it isn't their active workspace. A stale active workspace with no membership behind it is replaced.
- **The writes:** the invitation becomes `accepted`, a membership is created with the invited role (`admin`, `member` or `viewer`), and the workspace becomes the person's active workspace.
- **Viewers.** An invited Viewer is an ordinary Viewer: they see only boards shared with them. No API shares a board yet, so a new Viewer sees no boards.
- **Races.** Each of the three writes is conditional, so a request that loses a race stops at that step:
  - the claim only matches a usable invitation, so it is accepted once, even when it expires mid-request;
  - the membership's unique index stops two memberships in one workspace;
  - the active workspace only moves from the value read before the checks, as `POST /api/workspaces` does. So two acceptances for one person, or an acceptance and a new workspace, never both finish: the loser gets 409.
- **All or nothing.** The three writes run in one transaction where the database supports one (Atlas). On a standalone database, a failed step is undone newest first: the active workspace goes back only if it still points at the invited workspace, the membership is removed, and then the invitation is pending again.
- **Standalone limits.**
  - While a losing request is being undone, a second membership briefly exists.
  - If the undo itself fails, the failure is logged and the invitation stays accepted beside its membership, so a usable invitation never sits next to a membership it created. That person then gets 409 on later invitations until it's cleaned up.
- **Repeats.** Accepting again after success gets the 404, as in the mock. A client that lost the first response reloads its workspace either way.
- **The inviter's notification.** Once the acceptance has committed, the inviter gets one `role` notification, `"accepted your invitation"` (see [Activity and notifications](#activity-and-notifications)). It is skipped when the inviter's in-app preference for `role` is off, or when they are no longer a member of the workspace. It never goes to the person accepting. If writing or sending it fails, the failure is logged and the acceptance still stands with 200.
- **Nobody else is told live.** No event announces a new member, so presence needs a reload on both sides:
  - **Existing members** see the new member after their next `GET /api/workspace` (for example a reload). Until then the new member's presence is not shown, because the client only shows known members.
  - **The new member** sees others once they next send a presence update, or after the new member's own reload or reconnect (its `hello`). Their tab joined the workspace without a new connection, so it got no snapshot. The browser check saw an empty "Online now" until the inviter reloaded.

### Boards: `POST /api/boards` and reads

Implemented in the real server: creating a board (onboarding step 3 and the New board dialog), listing boards, opening one and applying a template to an empty board. Lists and cards have their own sections below. Editing a board itself (its name or dates) is not implemented.

All three need `Authorization: Bearer <access token>` and an active workspace the person still belongs to. The workspace always comes from the session; a `workspace`, `workspaceId`, `creator`, `viewers`, `version` or `id` in the body is ignored.

**Create:**

```http
POST /api/boards
Content-Type: application/json

{ "name": "Sprint 5", "template": "sprint" }
```

- `name`: 1 to 80 characters. Spaces are trimmed and runs of whitespace become one space.
- `template`: one of the four below, exactly. Anything else is refused; there is no default.

| `template` | Starter lists, in order (stage) | Starter cards |
| --- | --- | --- |
| `sprint` | Backlog, To do, In progress (`progress`), Review (`review`), Done (`done`) | none |
| `bugs` | New, Confirmed, Fixing (`progress`), Verified (`done`) | none |
| `content` | Ideas, Drafting (`progress`), Editing (`review`), Scheduled (`done`) | none |
| `blank` | List 1, List 2, List 3 | none |

Lists get positions 1, 2, 3… in that order. These match the frontend mock (`client/src/mocks/handlers/boards.js`); the card counts in the template picker only draw its thumbnails.

```json
{ "success": true, "message": "Board created", "data": { "id": "…", "workspaceId": "…", "name": "Sprint 5", "startDate": null, "endDate": null, "version": 1, "sharedWithGuests": false } }
```

The board and its lists are written all or nothing: in a transaction where the database supports one (a replica set such as Atlas), and otherwise a failed step removes the board and any lists already written.

**Repeats.** The frontend sends no `clientMutationId` here, so the server treats a second request from the same person, in the same workspace, with the same name and template, within **10 seconds**, as a repeat. The repeat gets the first board back (200) and nothing new is created. A repeat that arrives while the first is still running waits for it (up to 5 seconds). The server records this in the existing `MutationRecord` store, whose unique index lets only one of several simultaneous requests create the board.

| Status | When | Body |
| --- | --- | --- |
| **201** | Created | `data` as above |
| **200** | A repeat within 10 seconds | `{ "success": true, "message": "OK", "data": <the same board> }` |
| 400 | Invalid `name` or `template`; `message` names the problem, such as "Name your board." or "Pick a template: sprint, bugs, content, blank." | `{ "success": false, "message" }` |
| 401 | No valid access token | `"Your session has ended. Log in again."` |
| 403 | The account is not verified | `{ ..., "message": "Verify your email before continuing.", "data": { "unverified": true } }` |
| 403 | No active workspace, or no longer a member of it | `"Join a workspace first."` |
| 403 | A viewer (only owners, admins and members may create boards, as in `client/src/lib/permissions.js`) | `"You don't have permission to do that."` |
| 409 | A repeat whose first request has not finished after 5 seconds | `"This board is still being created. Try again in a moment."` |

**Read:**

- `GET /api/boards`: the workspace's boards in creation order, each with the board fields above plus `counts: { total, done, review, progress }`, counted by list stage.
- `GET /api/boards/:id`: `{ board, lists, cards }`, with lists and cards ordered by `position`.
  - Lists: `{ id, boardId, name, position, archived, stage, collapsed }`.
  - Cards: `{ id, boardId, listId, position, title, description, priority, labels, assigneeIds, startDate, dueDate, dependencyIds, checklist, version, createdAt, updatedAt, done, commentCount }`. A card's `id` is its display id, such as `TND-142`.
  - Status codes: 404 for a board that isn't in the active workspace, an unknown id or a malformed one; 403 for a viewer the board isn't shared with.
- **Visibility.** Owners, admins and members see every board in the workspace. Viewers see only boards that list them in `viewers`, which the frontend reads as `sharedWithGuests: true`. For everyone else, `sharedWithGuests` is true when the board is shared with at least one viewer. Owners and admins manage the list through [Sharing a board](#sharing-a-board-with-viewers-apiboardsidviewers).

### Cards: `POST /api/boards/:id/cards` and `PATCH /api/cards/:id`

Implemented in the real server: adding a card (the "Add card" field on a list), editing its fields (the card pane), moving it (drag and drop, keyboard moves and Undo) and deleting it (bulk delete). No Socket.io events are sent yet.

Both need `Authorization: Bearer <access token>`, a verified account and an active workspace the person still belongs to. The board must be in that workspace. Only owners, admins and members may write (`card:edit` in `client/src/lib/permissions.js`); viewers get 403 even on a board shared with them.

**Add a card:**

```http
POST /api/boards/:boardId/cards
Content-Type: application/json

{ "listId": "…", "title": "Write tests", "position": 3, "clientMutationId": "m_…" }
```

- `listId`: a list of this board, by the id the frontend has for it (the client's id for lists added in the app, otherwise the list's own id).
- `title`: 1 to 200 characters, trimmed.
- `position`: required and must be a number, as in the mock.
- **Placement.** The server always puts the new card at the end of the list, where the frontend adds cards. Its position is taken atomically from a per-list counter (in the existing `Counter` collection), so cards added at the same moment never share a position. The returned card carries the position the server chose.
- **Display id.** The card gets the next id from the `card` counter, such as `TND-142`. A failed request leaves a gap in the numbering, never a duplicate.
- **Assignee.** The creator is assigned to the new card, as in the mock.

**Edit a card:** `:id` is the card's display id.

```http
PATCH /api/cards/TND-142
Content-Type: application/json

{ "changes": { "title": "Renamed", "priority": "high" }, "clientMutationId": "m_…" }
```

`changes` may contain only these fields:

| Field | Rule |
| --- | --- |
| `title` | 1 to 200 characters, trimmed |
| `description` | HTML string, up to 50,000 characters |
| `priority` | `low`, `medium`, `high` or `urgent` |
| `dueDate` | `YYYY-MM-DD` (a real date) or `null` |
| `labels` | Up to 10 different labels, lowercase letters, numbers and hyphens |
| `assigneeIds` | Up to 50 different user ids, each a member of this workspace |
| `checklist` | Up to 100 items `{ id, text, done }` with different ids; text 1 to 200 characters |

Any other field (such as `listId`, `position`, `startDate` or `version`) is refused. An edit raises the card's `version` and the board's `version` by one each, and the last writer wins.

**Move a card:** `:id` is the card's display id.

```http
PATCH /api/cards/TND-142/move
Content-Type: application/json

{ "listId": "…", "position": 2.5, "clientMutationId": "m_…" }
```

- `listId`: a list of the **same board**, by the id the frontend has for it; it may be the card's current list. Otherwise 400 "That list no longer exists."
- `position`: any finite number, kept as sent. The frontend sends the midpoint between the card's new neighbours (`positionFor` in `client/src/lib/fractional.js`), so the start, middle or end of a list are all just positions.
- A move raises the card's `version` and the board's `version` by one. Other fields of the card are not touched.
- **Renumbering.** If, after the move, two cards of the destination list are less than `1e-6` apart (or at the same position), the server renumbers that list 1, 2, 3… in order (ties go by card id, as the frontend sorts), as the mock does. That counts as a second change, so the board version rises by two. The response card carries its renumbered position. Card versions are not raised by renumbering.
- **Simultaneous moves.** Where transactions are available, each move raises the board version first, so two moves on one board conflict there and one is retried after the other; each then sees the other's position. Without transactions, the later move sees the earlier one and renumbers if they collide.
- If a step fails, the move is undone (the card goes back, the board version is lowered again). A renumbering already done is left, because it keeps the order.

**Delete a card:** `:id` is the card's display id; the body carries only the mutation id.

```http
DELETE /api/cards/TND-142
Content-Type: application/json

{ "clientMutationId": "m_…" }
```

**200** `{ "success": true, "message": "OK", "data": { "version": 8 } }`, where `version` is the board version after the delete.

- **What is deleted.** The card is deleted together with its comments, as the mock does, and the board version rises by one. Counters, other cards and notifications are not changed. A display id is never reused, and other cards' `dependencyIds` simply stop listing it.
- **Repeats.** As in the mock, a repeat is recognised before the card is looked up. A delete sent again with the same `clientMutationId` after a lost response gets the original `{ version }` (200), not 404, provided the person may still edit that board. A delete with a **new** id for a card that is gone gets 404.
- **Failures.** If a step fails, the card and its comments are put back exactly as they were (same ids, display id and version), and the board version is lowered again. Putting back only inserts, so it never overwrites anything that exists again.

**Response** for adding, editing and moving: the same card shape as `GET /api/boards/:id`. `version` is the board version after the change.

```json
{ "success": true, "message": "OK", "data": { "card": { "id": "TND-142", "boardId": "…", "listId": "…", "position": 3, "title": "Write tests", "description": "", "priority": "medium", "labels": [], "assigneeIds": ["…"], "startDate": null, "dueDate": null, "dependencyIds": [], "checklist": [], "version": 1, "createdAt": "…", "updatedAt": "…", "done": false, "commentCount": 0 }, "version": 7 } }
```

**Repeats** (`clientMutationId`, required on both):

- **Same id, same body.** The same person sending the same id with the same body (compared without the id, in any key order) gets the **original response** again, with its original status; nothing is written twice. This holds even for simultaneous copies, and even if the card has changed since.
- **Same id, different body.** The same id with a different body or route is refused with **409**.
- **Failures.** Only successes are kept: a failed request can be sent again with the same id.
- **Access is checked again.** A repeat is answered only if the person may still write to the board.
- **Storage.** Records are kept in `MutationRecord` for 24 hours (open decision 2).

The write, the board version and the mutation record are all or nothing: one transaction where the database supports it, otherwise a failed step is undone. Undoing an edit never overwrites a later edit by someone else.

| Status | When |
| --- | --- |
| **201** | Card added |
| **200** | Card edited, moved or deleted |
| 400 | Invalid or missing field, unknown field, a list not on this board ("That list no longer exists."), an assignee who isn't a member, or a missing `clientMutationId` |
| 401 | No valid access token |
| 403 | Not verified, no active workspace (or no longer a member), or a viewer |
| 404 | A board or card that isn't in the active workspace, an unknown id or a malformed one |
| 409 | The `clientMutationId` was already used for a different request, or a repeat whose first request hasn't finished after 5 seconds |

### Lists: `POST /api/boards/:id/lists` and `PATCH /api/lists/:id`

Implemented in the real server, as the mock does (`client/src/mocks/handlers/boards.js`) and the frontend sends (`client/src/stores/boardStore.js`, `addList` and `updateList`):
- **Adding:** "Add list" at the end of a board.
- **Renaming and archiving:** from the list's menu.
- **Unarchiving:** "Undo" on the "Archived list" toast.

There is no reordering or deleting of lists, in the mock either.

Both need `Authorization: Bearer <access token>` for a verified account, with the role owner, admin or member (`list:edit` in `client/src/lib/permissions.js`) in the board's workspace, which must be the person's active one. Viewers get 403, even on a board shared with them.

**Add a list:**

```http
POST /api/boards/:boardId/lists
Content-Type: application/json

{ "id": "list_…", "name": "QA", "clientMutationId": "m_…" }
```

- `id`: optional; the frontend always sends one.
  - **Format:** the same characters as other client ids, up to 64. A 24-character hex id (the shape of a database id) is refused, because lists are found by either kind of id.
  - **Without one** (or with `null`), the server makes `list_<uuid>` as the frontend does. A repeat of the request gets that same list.
  - **Unique everywhere:** an id already used by any list, on any board, is 409.
- `name`: trimmed, 1 to 60 characters, no control characters. Spaces inside are kept as sent.
- Any other field is refused.
- **The new list:** goes after every list of the board, archived ones included, is not archived, and has **no stage**, whatever its name. So a list called "Done" doesn't count cards as done.
- **Positions:** come from a per-board counter that only grows (in the `Counter` collection), so lists added at the same moment never share one. A failed request leaves a gap, never a duplicate.

```json
{ "success": true, "message": "OK", "data": { "list": { "id": "list_…", "boardId": "…", "name": "QA", "position": 6, "archived": false, "stage": null, "collapsed": false }, "version": 8 } }
```

`list` has the same shape as the lists in `GET /api/boards/:id`. `version` is the board's new version.

**Change a list:**

```http
PATCH /api/lists/:id
Content-Type: application/json

{ "name": "Ready for QA", "archived": true, "clientMutationId": "m_…" }
```

- `:id` is the list's id as the frontend has it: the client's id for lists added in the app, the database id for template lists.
- `name` follows the rule above. `archived` must be `true` or `false`, not a string or number. Any other field is refused.
- **Both fields:** they may come together. The name is checked first, as in the mock, so an unusable name refuses the whole request.
- **Neither field:** only a `clientMutationId` is still a change, as in the mock: the list comes back as it is, the board version goes up, and `list:updated` is sent. The frontend never sends one.
- **Cards and stages:** cards are never touched. An archived list keeps its cards, and the frontend hides the list and its cards until it is unarchived. Renaming never changes a list's stage, so a template's "Done" list stays done.
- **Answer:** the same `{ list, version }` as when adding.

| Status | When | Body `message` |
| --- | --- | --- |
| **200** | Added or changed, or a repeat of a request that already succeeded (its original answer) | `data: { list, version }` |
| 400 | Unusable name | `"Give the list a name of up to 60 characters."` (the mock's text) |
| 400 | Unusable `id` when adding, or `archived` not a boolean | `"That list id is not valid."` / `"The archived value is not valid."` |
| 400 | Unknown field, or missing or malformed `clientMutationId` | `"Unsupported field: …"` / `"Every change needs a valid clientMutationId."` |
| 401 | No valid access token | `"Your session has ended. Log in again."` |
| 403 | Not verified; no workspace, or no longer a member; a Viewer | `"Verify your email before continuing."` (with `data: { unverified: true }`); `"Join a workspace first."`; `"You don't have permission to do that."` |
| 404 | Adding: the board is not in the active workspace, unknown or malformed | `"This board does not exist or was removed."` |
| 404 | Changing: no list has that id | `"This list does not exist or was removed."` |
| 404 | Changing: the list's board is not in the person's active workspace (in the mock's lookup order) | `"This board does not exist or was removed."` |
| 409 | Adding: the list id is already used (also when two requests send it at once) | `"A list with this id already exists."` |
| 409 | The `clientMutationId` was already used for a different request, or a repeat whose first request hasn't finished after 5 seconds | as for cards |

**Repeats, versions and events.**
- **Repeats.** Repeats work as for cards. The same person sending the same `clientMutationId` and body gets the original answer, after board access is checked again, with nothing applied twice, no new version and no event. The same id with a different body is 409, and refused or failed requests are not remembered.
- **Repeat after its list is gone.** If a template has since replaced the board's lists, a repeat of a finished change still gets its original answer, as long as the person may still edit that board.
- **Versions.** Each successful request raises the board version by exactly one, an empty change included.
- **Events.** It sends `list:created` or `list:updated` as `{ boardId, version, actorId, clientMutationId, list }`, with `list` exactly as in the answer. Like board events, they go:
  - only after the change has committed, and only the first time;
  - to the sender too;
  - only to sockets whose person may open the board when it is sent; a Viewer only when the board is shared with them.
- **All or nothing.** In a transaction where the database supports one. Otherwise:
  - a new list from a failed request is removed again;
  - a failed change puts the list back, but only if nobody has changed it since (the list's `__v` counts its changes), so a later change is never overwritten;
  - the board version never goes back down.

**Verified** in separate real browsers for an owner, a member and a Viewer, against the scratch database (see [Browser checks against a scratch database](#browser-checks-against-a-scratch-database)). Covered:
- adding, renaming, archiving and unarchiving, with each change reaching the other two live;
- the archived list and its card hidden, then back unchanged;
- the same board after a reload;
- one version step per change;
- every list change refused for the Viewer, on a shared board too.

### Comments: `/api/cards/:id/comments` and `/api/comments/:id`

These follow the frontend mock (`client/src/mocks/handlers/boards.js`, the comment routes, `mentions()` and `notify()`). `:id` in `/cards/:id/comments` is the card's display id (`TND-142`); in `/comments/:id` it is the comment's id.

A comment is `{ id, cardId, authorId, createdAt, text, reply, edited }`. `cardId` is the display id, `createdAt` is ISO, and `edited` becomes true after the first edit.

| Request | Who | Answer |
| --- | --- | --- |
| `GET /cards/:id/comments` | Anyone who may open the board: owners, admins, members, and a Viewer the board is shared with. A session is enough; the account need not be verified | The card's comments, oldest first |
| `POST /cards/:id/comments` `{ id?, text, reply?, clientMutationId }` | Owners, admins and members (verified) | 200 `{ comment, mentioned, version }` |
| `PATCH /comments/:id` `{ text, clientMutationId }` | The comment's author, while still an owner, admin or member (verified) | 200 `{ comment, mentioned, version }` |
| `DELETE /comments/:id` `{ clientMutationId }` | The comment's author, as for editing | 200 `{ version }` |

**Owners and admins cannot edit or delete someone else's comment.**

- **Fields:**
  - **`text`:** a string, trimmed, 1 to 4000 characters. Line breaks inside are kept.
  - **`id`:** the client's id (`c_<uuid>`), up to 64 letters, digits, `_` or `-`. Without one, the server makes `c_<uuid>`. A 24-hex id is allowed: comments are only ever found by this id.
  - **`reply`:** stored as `Boolean(reply)`, as the mock does. It only changes the wording of assignee notifications. There is no threading (`replyTo` is not used).
  - **Unknown fields are refused,** as for cards and lists.
- **Errors:**

  | Status | When |
  | --- | --- |
  | 400 "Write a comment of up to 4000 characters." | Empty, too long or not a string |
  | 400 "That comment id is not valid." | `id` not usable |
  | 400 "Unsupported field: …" | An unknown field |
  | 400 "Every change needs a valid clientMutationId." | No usable `clientMutationId` |
  | 401 | No session |
  | 403 "Verify your email before continuing." | A write from an unverified account |
  | 403 "You don't have permission to do that." | A Viewer, or the board not shared with them |
  | 403 "You can only change your own comments." | Editing or deleting someone else's |
  | 403 "Join a workspace first." | Someone with no workspace, such as a removed member |
  | 404 "This card does not exist or was removed." | Unknown or malformed card |
  | 404 "This board does not exist or was removed." | The card or comment is in another workspace, as the mock's `findCard` answers |
  | 404 "This comment was removed." | Unknown comment |
  | 409 "A comment with this id already exists." | The `id` is taken, on any card |
  | 409 for a reused `clientMutationId` | See repeats |

- **Mentions.**
  - **Matching:** `@` followed by a word (the mock's `/@(\w+)/g`) mentions everyone whose first name is exactly that word, case-sensitively, so two people called Mimansa are both mentioned.
  - **Who can be mentioned:** only people who may open the board (workspace members; a Viewer only when the board is shared with them), never the author.
  - **`mentioned`:** lists them all, including anyone whose in-app mention preference is off. They are listed but not notified, as in the mock. The frontend uses this list for "X was notified".
  - **On an edit,** only names that were not already in the text just before the edit count.
- **Notifications** quote the comment's text.
  - **Mentions:** `mention` "mentioned you in", to each mentioned person whose in-app mention preference is on.
  - **New comments only:** each card assignee who was not mentioned, is not the author, and may open the board gets `comment` "commented on" ("replied in" when `reply` is true), if their in-app comment preference is on. A mentioned assignee gets the mention only, never both.
  - **Edits:** notify newly mentioned people only. Deletes notify nobody and leave earlier notifications in place.
- **Activity.** A new comment logs `commented on TND-142`. Edits and deletes log nothing, as in the mock.
- **Versions and events.** Each create, edit and delete raises the board version by exactly one, an edit that keeps the same text included, and sends `comment:created`, `comment:updated` or `comment:deleted` with `{ boardId, version, actorId, clientMutationId, comment }`.
  - `comment:deleted` carries the whole comment as it was.
  - Mention and comment notifications go out as `notification:new` first.
  - As for lists and cards: only after the change has committed, only the first time, to the sender too, and only to sockets whose person may open the board when it is sent (a shared Viewer included).
- **Repeats.** The same `clientMutationId` and body gets the original answer, without writing, notifying or sending events again; a different body is 409. A repeated delete, or a repeated create whose card has been deleted since, still gets its original answer while the person may still edit the board.
- **All or nothing.** The comment, its notifications and its activity entry are written in one transaction where the database supports it. Otherwise:
  - a failed create removes what it wrote;
  - a failed edit puts the text back, but only if nobody has changed the comment since (its `__v`);
  - a failed delete puts the comment back exactly as it was;
  - the board version never goes back down.

  A comment added while its card is being deleted never outlives the card. Deleting a card deletes its comments.
- **Order of checks.** The body is validated first, as for every route here. A malformed request is 400 even where the mock would first have answered 403 or 404.

### Activity and notifications

Card changes write activity entries and notifications exactly where the frontend mock does (`client/src/mocks/handlers/boards.js`), and so does accepting an invitation (`client/src/mocks/handlers/auth.js`). Nothing else writes them yet.

| Change | Activity entry (`text`) | Notification |
| --- | --- | --- |
| Add a card | `created TND-142` | none: the creator is the only assignee |
| Edit a card | one per changed field, in the order sent: `changed the title`, `changed the description`, `changed priority to high`, `changed due date none → Dec 5`, `changed the labels`, `changed the assignees`, `checked "Step"` / `unchecked "Step"` (one item ticked), otherwise `edited the checklist` | `assignment`, `"assigned you"`, to each person **newly** added to `assigneeIds` |
| Move a card | `moved TND-142 from To do to Done`, only between lists | none |
| Delete a card | `deleted TND-142` | none |
| Add a comment | `commented on TND-142` | `mention` "mentioned you in" to each mentioned person; `comment` "commented on" / "replied in" to each assignee not mentioned. See [Comments](#comments-apicardsidcomments-and-apicommentsid) |
| Edit a comment | none, as in the mock | `mention`, to newly mentioned people only |
| Delete a comment | none, as in the mock | none |
| Create a board, apply a template | none, as in the mock | none |
| Accept an invitation | none, as in the mock | `role`, `"accepted your invitation"`, to the inviter, with `actorId` the new member and `boardId`, `cardId` and `quote` null. Written once the acceptance has committed, not in the same step (see [Invitation links](#invitation-links-get-apiinvitestoken-decline-and-accept)) |
| Ask for access | none, as in the mock | `role`, `"asked for access to <page>"`, to each workspace owner but the person asking, with `boardId`, `cardId` and `quote` null (see [Access requests](#access-requests-post-apiaccess-requests)) |

- **Who is notified.** A notification never goes to the person making the change, nor to anyone whose in-app preference for that type is off (`notificationPreferences.assignment.inApp`). It also only goes to someone who may open the board; a Viewer qualifies only when the board is shared with them. Assignees must already be workspace members.
- **All or nothing.** Entries and notifications are written in the same all-or-nothing step as the change: a failed change leaves none behind (rolled back in a transaction, or removed), and a repeat with the same `clientMutationId` gets the stored answer without writing them again.
- **Display ids are kept.** Each entry stores the card's display id (`cardDisplayId`), so `cardId` still names the card after it is deleted. Entries written before this field existed fall back to their card, if it still exists, and otherwise show `cardId: null`.
- **A card's history.** `GET /cards/:id/activity` lists one card's entries. As in the mock, a deleted card has no history there (404); its entries stay in `GET /activity`.
- **Email.** `assignment` and `mention` notifications are also emailed, see [Notification emails](#notification-emails). `due` notifications come from [Due-date reminders](#due-date-reminders), with an email if the person turned it on.

### Notification preferences: `GET` and `PUT /api/notifications/preferences`

The Inbox's "Notify me" panel reads and saves these. Both work on the signed-in person's own preferences only; no user id is ever taken from the request.

Preferences have exactly five types, each with two channels:

```json
{
  "mention":    { "inApp": true, "email": true },
  "assignment": { "inApp": true, "email": true },
  "due":        { "inApp": true, "email": false },
  "comment":    { "inApp": true, "email": false },
  "role":       { "inApp": true, "email": true }
}
```

These are also the defaults, the same as the mock's `defaultPreferences()` and the `User` model's `notificationPreferences` defaults.

- **`GET`:** needs a session; like `GET /notifications`, it does not need a verified account. It returns the stored preferences in the shape above. A type or channel that was never stored, or is not a boolean, comes back as its default.
- **`PUT`:** needs a session and a verified account. It replaces all ten values and returns them as saved, read exactly as the mock reads them:
  - Each value is converted with JavaScript truthiness (`Boolean(value)`). `false`, `0`, `""` and `null` become `false`; `true`, `1`, `"false"`, `[]` and `{}` become `true`.
  - **Missing values become `false`.** A type left out turns off both its channels, and a type sent as something other than an object (or a body that is not an object, or no body) turns everything off. The Inbox always sends the whole object, so this only affects other clients.
  - **Unknown keys are ignored and not stored,** at the top level (`clientMutationId`, `userId` and the like) and inside a type.
  - Only `notificationPreferences` is written. Every other field of the account stays as it was, apart from Mongoose's `updatedAt`.
  - Nothing is refused for its content. A malformed JSON body gets the usual 400 "Request body is not valid JSON" and changes nothing.
  - Saving twice is harmless, so no `clientMutationId` is needed.
- **Errors:**

  | Status | When |
  | --- | --- |
  | 401 "Your session has ended. Log in again." | No session, or the account is gone |
  | 403 "Verify your email before continuing." with `data.unverified: true` | `PUT` from an unverified account |

- **Effect.** The in-app channel controls the notifications that exist today: `assignment` (card edits) and `role` (an accepted invitation, to the inviter). Turning it off stops new ones and leaves existing ones in the inbox. The in-app choice for `due` controls [due-date reminders](#due-date-reminders). The email channel controls [notification emails](#notification-emails) for `assignment` and `mention`, and due-date reminder emails for `due`; the email choices for `comment` and `role` are stored but send nothing yet. No Socket.io event is sent when preferences change.

### Notification emails

`assignment` and `mention` notifications are also sent by email (`server/src/services/notificationEmail.js`). `due` notifications are emailed too, by [due-date reminders](#due-date-reminders), through the same function. No other type sends email: not `comment` or `role` (role changes, removal, sharing, access requests, accepted invitations). Invitations, verification and password reset have their own emails.

- **When.** Assigning someone on a card (`PATCH /cards/:id` with new `assigneeIds`), and mentioning someone in a new or edited comment (only people newly mentioned by an edit).
- **Who.** Only the recipient of a notification that was written, so the in-app rules come first: never the person acting, the in-app preference for that type must be on, and only someone who may open the board (a Viewer only when it is shared with them). There is no email without the in-app notification. Then, when sending:
  - the email preference for that type must be on (`notificationPreferences.assignment.email`, `notificationPreferences.mention.email`), as saved now. Both are on by default. A value that was never saved, or is not a boolean, counts as its default, as `GET /notifications/preferences` shows it;
  - access is checked again with the rule board events use: the board's workspace is the person's active one, they are still a member, and a Viewer is still shared on it. Someone who lost access, or whose card was deleted, in the meantime gets no email;
  - the account must be verified.
- **Once, and only after the change is saved.** Emails are handed over after the write has committed, for the first successful execution of a request only, at the same point as `notification:new`:
  - a refused or failed change, or a transaction that was rolled back, sends nothing. That includes an attempt the driver ran again after a transient error;
  - a repeat with the same `clientMutationId` returns its stored answer without sending again. A retry after a failure sends once.
- **Order.** `notification:new` goes out first, then the board event (`card:updated`, `comment:created`, `comment:updated`), then the email is handed over, all before the HTTP response.
- **Delivery.** Through the same transport as the other emails: Resend in production, and in development when `RESEND_API_KEY` and `EMAIL_FROM` are both set; otherwise the in-memory outbox (readable at `GET /api/dev/emails` in development). Sending runs in the background, so a slow or failing provider never delays or fails the request. A failure is logged with a masked address (`m***@team3.dev`) and the subject only.
- **Content.** Plain text: who acted, the card's display id and title, the board's name, and for a mention the comment as it was saved (shortened to 500 characters). The link is `CLIENT_URL/b/<boardId>/c/<cardId>`; it carries no token, so the card still needs a signed-in person who may open it. Names are kept to one line in the subject. For example:

  ```text
  Subject: Tirth Vaghela assigned you TND-7 on SyncSpace

  Hi Mimansa,

  Tirth Vaghela assigned you TND-7, "Fix the login page", on the board Sprint 14.

  Open the card:
  https://app.example.com/b/6650c0ffee0000000000abcd/c/TND-7

  You can turn these emails off in SyncSpace, under Inbox → Notify me.
  ```

- **Limitations.**
  - At most once: an email is not stored or retried. A server that stops between saving the change and handing the email over, or a provider that refuses it, means that email is lost; the in-app notification remains.
  - No batching: each assignment or mention is at most one email. They are capped: one per recipient, card and type every 10 minutes, and 30 per recipient an hour. An email over a cap is skipped, while its in-app notification is still saved and delivered. Due-date reminders are not capped. See [Redis: connection, real-time and limits](#redis-connection-real-time-and-limits).
  - With several server instances, each sends only the emails for its own requests, so nothing is sent twice.

### Logs, request IDs, errors and metrics

Production observability (Phase 21; owner Manish). No new package and no external service.

**Log records.** One line per record: `{ time, level, env, service: "syncspace-api", event, msg, requestId?, ...fields }`. Production writes JSON for Render's log stream or any log drain; development writes readable lines. `event` is a stable dotted name to search and alert on, such as `http.request`, `error.reported`, `job.failed`, `socket.auth_refused` or `notes.save_failed`. Code is in `server/src/utils/logger.js`.

| Setting | Values | Default |
| --- | --- | --- |
| `LOG_LEVEL` | `debug`, `info`, `warn`, `error`, `silent` | `debug` in development, `info` otherwise |
| `LOG_FORMAT` | `json`, `pretty` | `json` in production, `pretty` otherwise |
| `METRICS_TOKEN` | at least 24 characters | unset: no metrics endpoint |

These settings are optional and aren't in `server/.env.example` yet. An unusable value stops the server, naming the setting but never its value.

**Requests** (`server/src/middleware/requestContext.js`, which replaces morgan):
- **Request IDs:** every request gets an ID. A proxy's `X-Request-Id` is reused when it is 8–64 characters of letters, digits, `.`, `_` and `-` (Nginx sends its own). Anything else gets a new UUID.
- **Where the ID appears:** in the `X-Request-Id` header of every response, and on every log record made while the request is handled.
- **The request log:** one `http.request` record when the request ends, with method, route template (`/api/notes/:id`), status, duration and the user's id. Health checks are logged at debug.
- **What's never logged:** the query string, body, headers or referrer. A path appears only when no route matched, with invitation tokens replaced.

**Errors** (`server/src/services/errorReporter.js`):
- **Unexpected errors** are reported once, at the boundary: the error handler, an unhandled rejection, an uncaught exception. Each report is one `error.reported` record with the request ID, route, a scrubbed message and the stack.
- **Client responses:** an unexpected error answers 500 `{ success, message: "Internal server error", requestId }`. The ID lets support find the log; there's never a stack or detail.
- **Expected errors are not failures:** validation, sign-in, permission, not found and rate limits appear only in the request log. A deliberate 503 is logged as a warning.
- **Provider hook:** a provider can be attached later with `useErrorProvider`; it needs approval for any new package or account. Nothing is configured today.
- **Crashes:** an uncaught exception or an unhandled promise rejection is reported, then the server shuts down cleanly (open notes saved) and exits with 1, so the platform starts a fresh one. Either means work failed half-way on an unexpected path, and in-memory state can't be trusted afterwards. This matches Node's own default; Phase 21 had kept running after a rejection, and the Phase 22 review changed that.

**Never logged.** Applied to every record:
- fields named like a password, token, secret, hash, cookie, authorization, signature, API key, query, cursor, text, content, body or state are replaced by `[redacted]`;
- JWTs, bearer tokens, signed URL parameters (such as `signature`, `api_key` and `expires_at`), credentials in connection strings and invitation tokens in paths are scrubbed from strings;
- email addresses, the values quoted by database duplicate-key errors and the raw input quoted by failed casts are scrubbed too (Phase 22). An address already masked, such as `a***@team3.dev`, is left as it is;
- a log output that fails (a closed pipe) loses log lines, never the server;
- note edits are counted, never logged one by one.

**Health and metrics** (`server/src/controllers/healthController.js`):
- **`GET /api/health`** checks liveness and never touches the database.
- **`GET /api/health/ready`** checks readiness: the database only. Real-time and jobs degrade without taking an instance out of rotation, so a dependency failure never causes a restart loop. It also reports `redis`, Redis's status (`not-configured`, `connecting`, `connected`, `reconnecting` or `disconnected`), which never decides readiness.
- **`GET /api/health/metrics`** answers only with `Authorization: Bearer <METRICS_TOKEN>` (401 otherwise, 404 without the setting), with `Cache-Control: no-store`. For this instance since it started, it returns:
  - status (`ok` or `degraded`), database and real-time state, uptime, memory;
  - requests by status class and by route template (count, errors, average and maximum ms), and a latency histogram;
  - counters: errors reported; socket connections, sign-in failures, board joins and denials, revoked disconnects; delivery failures; note joins, edits, revocations, and save and snapshot failures; attachment cleanup failures; reminder failures;
  - each job's runs, failures, consecutive failures, last success and failure, last error name and message, and last summary;
  - Redis: its status (`redis`), the gauge `redis.connected`, and the counters `redis.errors`, `redis.reconnects`, `redis.command_timeouts`, `redis.queue_full`, `redis.stall_restarts`, `rate_limit.refused_unavailable`, `rate_limit.memory_fallback`, `quota.give_failed` and `notifications.email_skipped` (with `.cooldown` and `.hourly`);
  - account emails: `auth.email_sent`, `auth.email_skipped` (with `.over-quota` and `.quota-unavailable`), `auth.email_failed`, `auth.email_unknown` and `auth.background_failed`.

  It never includes ids of people, content, queries or tokens.

**Shutdown.**
1. Background work (open notes saved, sockets closed, jobs finished) gets up to 10 s.
2. Requests in progress get as long again.
3. Redis is closed (within 3 s, otherwise the connection is cut), then the database, and the result is logged (`Shut down in N ms (exit code C)`).
4. Logs are flushed before the process exits.

### Redis: connection, real-time and limits

Redis Phase B (`docs/redis-plan.md`): built and tested, and checked against a real Redis 7.0.15 (see Validation below). Redis is optional: without `REDIS_URL` everything works as before, in one process's memory.

**The API still runs as one instance.** Presence and live notes are not shared between instances yet (Phase C), and Redis on Render is not set up, so running several instances is not supported.

**Connection** (`server/src/config/redis.js`):
- **`REDIS_URL`:** `redis://` or `rediss://` (TLS), with a host; a database number may follow, such as `/1`.
  - **Empty or unset:** Redis is off, and every count stays in this process's memory, as before. The server logs `Redis: off (no REDIS_URL); running as one instance.`
  - **Set but unusable:** the server refuses to start, naming the setting but never its value.
- **One shared client per process** (node-redis 5.10.0):
  - it connects after MongoDB and before the server listens;
  - startup waits at most 10 s for it, then goes on without Redis and keeps retrying in the background;
  - each connection attempt times out after 5 s;
  - retries start at 250 ms and double to at most 10 s, plus up to 250 ms of random spread, and never stop.
- **Status:** one of `not-configured`, `connecting`, `connected`, `reconnecting` or `disconnected`, taken from the client's own events.
- **Commands** (rate limits and quotas) wait at most 1 s:
  - a command not yet written by then is removed from the client's queue, and the queue holds at most 1,000 commands;
  - a timeout starts a check: one `PING`, also given 1 s;
  - if that fails too, the connection is presumed dead and replaced. `destroy()` rejects every queued command, then the same client object reconnects, so everything using it carries on;
  - a Redis that is slow but still answers is left alone.
- **Health:**
  - `GET /api/health` never depends on Redis.
  - `GET /api/health/ready` reports `redis` (the status word), but only the database decides readiness, so a Redis outage never fails readiness or causes a restart loop.
  - `GET /api/health/metrics` adds `redis` (the status word), the gauge `redis.connected`, and the counters `redis.errors`, `redis.reconnects`, `redis.command_timeouts`, `redis.queue_full` and `redis.stall_restarts`.
- **Shutdown,** in order:
  1. Socket.io, with its Redis adapter closed last;
  2. the HTTP server;
  3. Redis: a clean close within 3 s, otherwise the connection is cut and its queue emptied;
  4. MongoDB.
- **Never logged or returned:** the URL, user name or password. Connection errors are logged by their code only (such as `ECONNREFUSED`).

**Socket.io** (`server/src/realtime/redisAdapter.js`):
- **With Redis connected,** the main namespace (`/`) uses `@socket.io/redis-streams-adapter` 0.3.1. Board events, notifications and other room broadcasts then reach sockets on every instance.
  - If Redis connects after startup, the adapter is installed then, once, and connected sockets keep their rooms.
- **Without Redis** (not configured, or not connected yet): the in-memory adapter, as before.
- **Live notes (`/notes`) always use the in-memory adapter.** Their design for several instances is Phase C.
- **During an outage** the Streams adapter stays installed:
  - its commands fail at once, so events still reach this instance's sockets without delay;
  - `fetchSockets()`, which delivers board events, answers with this instance's sockets;
  - other instances miss events until Redis is back, then delivery between instances resumes on its own.
- **What it keeps in Redis:**
  - the stream `syncspace:socket.io`, trimmed to about 10,000 entries, with no expiry;
  - PUB/SUB channels starting with `syncspace:socket.io#`.

  Neither name includes the environment, so staging and production need separate Redis instances.
- **Connections:** the adapter opens **two more connections** per instance, copies of the shared client: a stream reader and a subscriber. Each API instance therefore uses three.
- **Limitation:** the adapter's own two connections are not covered by the stalled-connection check above. If one silently dies, its reader can stall until TCP gives up (minutes), pausing delivery between instances. Delivery on each instance is unaffected.
- **Not built yet:** WebSocket-only transport (decision 6 in `docs/redis-plan.md`). The client and server still allow HTTP long-polling, which needs sticky sessions with several instances.

**Rate limits** (`server/src/middleware/rateLimiter.js`, `authRateLimits.js`, and the route files):

| Limiter | Limit | Counted by | Routes | Redis configured but unavailable |
| --- | --- | --- | --- | --- |
| `api` | 300 per 15 min | IP | Every `/api` route except `/api/health` | Memory, on this instance |
| `auth-login` | 20 per 15 min | IP | Log-in, password change | Memory |
| `auth-token` | 20 per 15 min | IP | Verify email, reset password | Memory |
| `auth-session` | 60 per 15 min | IP | Refresh, logout, ending sign-ins | Memory |
| `invite-link` | 20 per 15 min | IP | Reading, declining and accepting an invitation link | Memory |
| `search` | 60 per minute | Person | `GET /api/search` | Memory |
| `auth-signup` | 10 per hour | IP | Sign-up | **503** |
| `auth-email` | 5 per 15 min | IP | Forgot password, resend verification | **503** |
| `workspace-invite` | 20 requests per hour | IP | Inviting, resending an invitation | **503** |

- **Where counts are kept:**
  - Redis not configured: in memory, as before;
  - Redis connected: in Redis, under `syncspace:<NODE_ENV>:rl:<limiter>:<key>` (string keys that expire with their window).
- **Over a limit:** 429 `"Too many requests. Please try again later."`, with `RateLimit-Policy` and `RateLimit` headers (draft-8).
- **The three email-sending limiters fail closed** (`auth-signup`, `auth-email`, `workspace-invite`). When Redis is configured but can't be used (not connected, a failing command, or no answer within 1 s), they answer 503 `"This is temporarily unavailable. Please try again in a minute."` with `Retry-After: 30`. Nothing after the limiter runs, so no account, token or email is created.
- **The other limiters fall back to memory.** Counts kept in memory during an outage stay on that instance and are not copied into Redis.

**Email protections:**
- **Account emails, per account** (H1; details in [Account emails and links](#account-emails-and-links)). There is no limit per address any more:
  - **Quotas:** password reset 3 an hour, verification 3 an hour, the "already registered" email 1 an hour, each keyed by account id and taken just before the email is sent. Addresses without an account count nothing.
  - **Over a quota,** the email is skipped silently: the answer is the same, so it reveals neither the account nor the quota.
  - **Where counted:** in Redis when connected (`syncspace:<NODE_ENV>:quota:account-email-<kind>:<account id>`), in memory when Redis is not configured. **Redis configured but unavailable:** the email is not sent, and the answer stays the same.
- **60 invitation emails an hour per workspace** (`server/src/services/invitationService.js`):
  - **What counts:** addresses that will actually be emailed. Members and addresses with a pending invitation aren't counted, and a repeated address counts once. Resends share the same count.
  - **Reserved atomically before anything is created.** Units for addresses that weren't emailed after all (invited meanwhile, or the email failed) are given back.
  - **Over the limit:** 429 `"This workspace can send up to 60 invitations an hour. Try again later."` with `data.retryAfter` in seconds.
  - **Redis configured but unavailable:** 503, as above but without the `Retry-After` header, before any invitation is created.
- **A resend waits 10 minutes** after the invitation was last emailed (created or sent again):
  - **Too soon:** 409 `"This invitation was sent less than 10 minutes ago. You can send it again in N minutes."` with `data.retryAfter`, and nothing is sent.
  - **Kept in MongoDB, not Redis.** The time it was last emailed is `expiresAt` minus 7 days, checked in the same atomic update that replaces the link, so of several resends at once only one emails.
  - **A failed email** puts the previous expiry back, so no cooldown starts.
- **Assignment and mention emails** (`server/src/services/notificationEmail.js`):
  - **Caps:** at most one email per recipient, card and type every 10 minutes, and 30 per recipient an hour across both types.
  - **Over a cap,** the email is skipped; the in-app notification is still saved and delivered. Skips are counted in the metrics (`notifications.email_skipped`, `.cooldown`, `.hourly`) and logged with the type, recipient id and reason only.
  - **Where counted:** in Redis when connected; otherwise in memory. They never answer 503 and never block a card edit or comment.
  - **Due-date reminder emails are not capped.**
- **Giving units back** (`server/src/services/rateQuotas.js`). A take returns a reservation tied to the store (Redis or memory) and the window that counted it. Units go back only there, and at most once.
  - **Redis unreachable when giving back:** the failure is logged and counted (`quota.give_failed`), and the units are never given to memory instead.

**Known risks:**
- **H1 (fixed): anyone could block someone's address for an hour.** Three requests naming an address, from any IP, used to block that person's password reset, verification resend and sign-up, through the per-address limit. That limit is gone: quotas are per account, over-quota emails are skipped without a refusal, and up to three links stay valid, so a stranger's requests can't get the owner's own requests refused or void the link they already hold. What remains:
  - a stranger can still use up an account's hourly quota, so a new email may not arrive for up to an hour; earlier links keep working;
  - the background email work is not durable: a server that stops before it finishes loses it (see [Account emails and links](#account-emails-and-links));
  - answers don't depend on whether the account exists, but are not strictly constant-time: background work shares the server.
- **M1: the resend cooldown depends on the 7-day expiry.** Changing `INVITATION_TTL_MS`, adding a feature that extends invitations, or a data fix to `expiresAt` breaks it:
  - a shorter expiry blocks resends for days;
  - a longer one skips the cooldown for older invitations.
- **A command that times out may still run in Redis.** A count can then be one higher than the emails sent: stricter, never looser.
- **Memory fallbacks are per instance.** With several instances, memory-counted limits allow that many times as much during an outage.

**Local development with Redis:**
- **What you need:** Redis 7.0 or newer (checked with 7.0.15). The packages (`redis` 5.10.0, `@socket.io/redis-streams-adapter` 0.3.1, `rate-limit-redis` 6.0.2) are installed with the server's other dependencies.
- **Setting:** `REDIS_URL=redis://127.0.0.1:6379` in `server/.env`, or leave it empty to run without Redis. Use a Redis on your own machine, never a shared or production one.
- **Checking it:**
  1. `redis-cli -h 127.0.0.1 -p 6379 PING` answers `PONG`.
  2. Start the API: it logs `Redis connected` and `Real-time: Redis adapter on (events reach every instance).`
  3. `GET http://localhost:5000/api/health/ready` shows `"redis":"connected"`.
- **On Windows with WSL:**
  - Ubuntu's `redis-server` service starts when the distribution boots;
  - WSL stops an idle distribution, and Redis with it.
- **Expected `ERR` replies with Redis 7.0 and node-redis 5.10.0:** two per connection (`ERR unknown subcommand 'SETINFO'`).
  - The client sends `CLIENT SETINFO`, a Redis 7.2 command, and deliberately ignores the error.
  - They show in Redis's error statistics; they are not failed application commands.
- **Tests:** `npm test` never uses a real Redis (tests blank `REDIS_URL`). The Redis code is tested with stand-ins:

  ```bash
  # from server/
  npm test -- tests/config/redis.test.js tests/config/redisCommands.test.js tests/services/rateQuotas.test.js tests/realtime/redisAdapter.test.js tests/api/rateLimitRedis.test.js tests/api/emailProtection.test.js tests/api/accountEmails.test.js
  ```

**Validation (2026-12-10):**

| Run | Against | Result |
| --- | --- | --- |
| Integration checks | **Real Redis 7.0.15**, `127.0.0.1:6379`, an empty database used only for the checks | **25 of 25 passed**: both quota Lua scripts (take, give back, concurrency, expiry), `rate-limit-redis` shared by two independent clients, the Streams adapter between two instances (including killed connections), and an 8 s outage with automatic recovery |
| Focused Redis, quota, rate-limit, adapter and email-protection suites | Stand-ins (no Redis) | 8 suites, 156 of 156 |
| Full server suite | Stand-ins (no Redis) | 97 suites, 1,950 of 1,950 |
| Full server suite, after H1 (per-account quotas) | Stand-ins (no Redis) | 98 suites, 1,970 of 1,970 |

- **H1 came after the real-Redis run.** The per-account quotas use the same quota scripts the run checked, but under new names, and they have been tested only with stand-ins and the memory store.
- **Where the checks live:** they ran from a script outside the repository, so repeating them needs that script added to the project, or the planned Redis service in CI.
- **Not tested:** Valkey, and Render Key Value.

### Search: `GET /api/search`

Cards, comments and live notes of the active workspace that the signed-in person may open now (Phase 19; notes added in Phase 20; schema approved by Mimansa, contract by Priyanka). A session is enough, as for other reads. `server/src/services/searchService.js`, `validators/search.js`.

| Parameter | Rule |
| --- | --- |
| `q` | Required string, 2 to 100 characters, at most 10 words. Unicode NFKC, whitespace collapsed; `"` and `-` become spaces, so MongoDB's phrase and exclusion syntax cannot be used. Exactly a card id (`tnd-142`, any case) looks that card up instead. |
| `type` | `all` (default), `cards`, `comments` or `notes` |
| `limit` | 1 to 20, default 10, per type |
| `cursor` | From a previous answer's `next`, with the same `q`, `type` (`cards`, `comments` or `notes`; never `all`) and `limit` |
| anything else, a repeated or nested parameter | 400 `"Check the search and try again."` |

Answer `{ cards: { items, next }, comments: { items, next }, notes: { items, next } }` (only the type asked for). No totals or counts anywhere.
- **Card item:** `{ id, title, boardId, boardName, listId, listName, done, match, snippet, highlights }`; `match` is `id`, `title`, `labels` or `description`. Titles weigh 10, labels 5, descriptions 1.
- **Comment item:** `{ id, cardId, cardTitle, boardId, boardName, authorId, createdAt, edited, snippet, highlights }`. Navigate to `/b/{boardId}/c/{cardId}`.
- **Note item:** `{ id, title, boardId, boardName, match, snippet, highlights, updatedAt }`, where `match` is `title` or `text`. Navigate to `/notes/{id}`.
  - **What is searched:** the title (weight 10) and the note's stored plain text (`Note.text`, weight 1). The Yjs document, stored edits (`NoteUpdate`) and history (`NoteSnapshot`) are never searched or returned.
  - **When new text shows up:** the plain text is written when edits are folded in, 1 to 5 seconds after typing pauses, so the newest words appear in search after that.
  - **Snippet:** `null` when only the title matches.
  - **Permissions:** a note follows its board, by the same rules as cards. Boards have no archive, so every note on a board one may open is searched.
- **Snippets** are plain text (descriptions as `descriptionText`, never HTML or link addresses), at most 160 characters around the first match with `…` where cut; `null` for title, label and id matches. `highlights` are `[start, end)` offsets into the snippet of whole words starting with a query word; a stemmed match may have none.
- **Who sees what.** Scope is part of each query: the active workspace (403 `"Join a workspace first."` without a membership), boards from `visibleBoardIds` (a Viewer: boards shared with them), nothing on an archived list (cards, and comments on their cards). Cards in a `done` list are included and marked `done`. Deleted cards and comments are gone at once. Revoked sharing, an archived list or a removed card drops out of the next request.
- **Paging.** Best match first, then by id; at most 100 results per type over all pages. `next` is a cursor signed with HMAC-SHA256 (key derived from `JWT_ACCESS_SECRET`), holding only where the page ended; the signature also covers the person, active workspace, query, type and page size. Edited, expired (15 minutes), another person's or another search's cursor, or one from before switching workspace: 400 `"This search has expired. Search again."`.
- **Limits and privacy.** 60 searches a minute per person (429), counted in Redis when it is connected and per server process otherwise; `Cache-Control: no-store`; queries longer than 2 seconds stop with 503 `"Search is taking too long. Try more specific words."`; the request log never includes the query string.
- **Data.** Cards carry `workspace` and `descriptionText`, comments `board` and `workspace`, written by `createCard`, `updateCard` and `createComment` (undone with them). Text indexes `card_search`, `comment_search` and `note_search` (Phase 20, approved by Mimansa: `{ workspace, title, text }`) start with `workspace`. Notes need no backfill. Data written before Phase 19 needs the backfill: `node src/jobs/runBackfillSearch.js --dry-run`, then `--write` (only documents still missing a field; a card edited meanwhile keeps its edit; safe to repeat). Run it on staging first, and on shared databases only with Mimansa's agreement.
- **Creating the indexes.** Production should not rely on the server building indexes at start. `node src/jobs/createSearchIndexes.js --dry-run` (from `server/`) lists each search index as present, missing or different. `--write` creates only the missing ones, and never drops or changes an index. Run it on staging first, and on shared or production databases only with Mimansa's and Manish's agreement.
- **Not covered:** prefix or fuzzy matching (`tipt` does not find `tiptap`), stemming other than English.

### Live notes: `/api/notes` and the `/notes` socket namespace

Shared notes that several people edit at once, with each other's cursors (Phase N: Aadarsh realtime, Tirth REST, model approved by Mimansa, contract agreed with Priyanka). Content is a Yjs document edited through TipTap's Collaboration and CollaborationCaret extensions. Packages: `yjs` 13.6.33 and `y-protocols` 1.0.7 (server and client), `@tiptap/extension-collaboration`, `@tiptap/extension-collaboration-caret` 3.35.1 and `@tiptap/y-tiptap` 3.3.1 (client).

**Permissions follow the note's board** (`boardAccess`, checked on every request and every join): owners, admins and members edit; a Viewer reads notes of boards shared with them; the note's creator, owners and admins delete. Other workspaces: 404. Role changes, removal and sharing changes apply to open notes at once (`note:access`, `note:revoked`); logging out or a password reset ends the notes connection too.

| Request | Body | Answer |
| --- | --- | --- |
| `GET /api/notes?boardId=` | | `{ notes }`, newest first (up to 200), on boards one may open; `boardId` optional |
| `POST /api/notes` | `{ boardId, title, clientMutationId }` | 201 `{ note }`; editors only |
| `GET /api/notes/:id` | | `{ note }` |
| `PATCH /api/notes/:id` | `{ title, clientMutationId }` | `{ note }`; editors |
| `DELETE /api/notes/:id` | `{ clientMutationId }` | `{ note: { id } }`; creator, owners, admins. Its stored edits and history go with it; open editors get `note:deleted` |
| `GET /api/notes/:id/history` | | `{ snapshots }` (`{ id, title, excerpt, createdAt, createdBy, reason }`), without content |
| `POST /api/notes/:id/history/:snapshotId/restore` | `{ clientMutationId }` | `{ note }`; editors. The content becomes the snapshot's as one ordinary edit, so open editors follow; the replaced content is saved first |

A note is `{ id, boardId, title, excerpt, createdBy, updatedBy, createdAt, updatedAt, canEdit, canDelete }` (never its document). Titles are 1 to 120 characters. Writes are repeat-safe by `clientMutationId`.

**Socket namespace `/notes`** (same `auth: { token }` as the default namespace, which is unchanged):

| Event | Direction | Payload | Answer |
| --- | --- | --- | --- |
| `note:join` | client → server | `{ noteId, stateVector, clientId }` | `{ state, stateVector, canEdit, title }` or `{ error }` |
| `note:update` | both | `{ noteId, update }` (Yjs update, up to 512 KB) | to the server: `{ ok: true }` once stored, or `{ error }` |
| `note:awareness` | both | `{ noteId, update, clientId }` (cursors, names; up to 16 KB) | relayed to the others |
| `note:leave` | client → server | `{ noteId }` | |
| `note:joined`, `note:left` | server → client | `{ noteId }`, `{ noteId, clientIds }` | resend your awareness; remove their cursors |
| `note:access`, `note:revoked`, `note:deleted` | server → client | `{ noteId, canEdit }`, `{ noteId }` | |

On joining, the client sends its state vector and then whatever the server lacks, so edits made offline are sent on reconnect.

**Storage and durability** (`server/src/services/noteDocs.js`):
- **Every edit is stored (`NoteUpdate`) before it is acknowledged**, then applied and sent to the others. A server that stops loses nothing it acknowledged: loading a note applies its state and every stored edit.
- After a pause in editing (1 s, at most 5 s), edits are folded into `Note.state` with the version they were read at; a second writer makes that write miss, its state is merged in (Yjs merges without loss) and the write tried again. Only the edits folded are then removed. Shutdown folds every open note before the database closes.
- Limits: 5 MB per note, 512 KB per edit; plain text (`Note.text`, up to 20,000 characters) is kept for the list and for search.
- **History:** a snapshot (`NoteSnapshot`) at most every 10 minutes while a note is edited, and one before each restore; the latest 50 per note are kept.

**Lifecycle:** a note belongs to one board for good. Boards have no archive yet and no delete API; a note whose board no longer exists is 404. Notes are found by `GET /api/search` (`type=notes`, and in `type=all`).

**Limits:** one server instance (documents and rooms are in that process's memory; a second instance merges correctly on save but its editors do not see each other live). The `/notes` namespace keeps the in-memory Socket.io adapter even when Redis is connected: sharing live notes between instances is Phase C (`docs/redis-plan.md`). Mock mode (`npm run dev`) keeps a note in the browser and syncs its tabs; it is for the UI only. Real behaviour is tested against the server: `server/tests/realtime/notes.test.js`, `server/tests/api/notes.test.js`, `server/tests/api/noteDocs.test.js`, and in a real browser with `node tests/e2e-real/run.mjs`.

### Attachments: files on cards

Files attached to a card, stored in Cloudinary through its REST API, with no SDK (agreed: Tirth for the API, the `Attachment` model approved by Mimansa, the contract agreed with Priyanka, events agreed with Aadarsh, settings agreed with Manish).

**Permissions follow the card's board** (`boardAccess`, on every request): owners, admins and members upload and remove files; a Viewer opens and downloads files on boards shared with them. Other workspaces, and anything unknown, get 404. Nothing the client sends decides the workspace, board, card, uploader or storage location.

**Uploading** goes straight from the browser to Cloudinary; the session token is never sent there.
1. `POST /api/cards/:id/attachments/uploads` with `{ fileName, mimeType, size, clientMutationId }`. The server records a *pending* upload and signs it for one private public id that it chooses: `syncspace-<env>/<workspace>/<board>/<card>/<32 random hex>`, with the extension kept for non-images. The signature covers `public_id`, `timestamp`, `type=private` and `overwrite=false`. The API secret never leaves the server, and the signature is never stored.
2. The browser posts the returned `upload.fields` and the file to `upload.url`, showing progress.
3. The uploader sends `POST /api/attachments/:id/confirm`. The server asks Cloudinary's Admin API for the stored asset, then lists the file only if all of these hold:
   - it is private, at that public id;
   - it has the authorised resource type;
   - it is at most 10 MB, by Cloudinary's count;
   - for images, it has a matching format.

   A file that fails these checks is deleted from Cloudinary and refused with 422.

**Allowed files:** PNG, JPEG, GIF, WebP, PDF, TXT, CSV, DOCX, XLSX and PPTX. The rules are:
- the extension must match the type, so SVG and HTML are never accepted;
- files can be up to 10 MB, with 20 files per card;
- one person can have up to 10 uploads in progress on a card.

| Request | Body | Answer |
| --- | --- | --- |
| `GET /api/cards/:id/attachments` | | `{ attachments }`, oldest first; ready files only |
| `POST /api/cards/:id/attachments/uploads` | `{ fileName, mimeType, size, clientMutationId }` | 201 `{ attachmentId, upload: { url, fields }, expiresAt }`. Editors only. A repeat gets the same upload |
| `POST /api/attachments/:id/confirm` | `{ clientMutationId }` | 201 `{ attachment, version }`; 200 with the same answer when it was already confirmed. Other answers: 409 if the file hasn't arrived; 422 if it was refused; 410 if the upload expired; 502 if Cloudinary failed or timed out (the upload stays pending, so try again); 404 for anyone but the uploader |
| `GET /api/attachments/:id/url?download=true` | | `{ url, expiresAt }`: a signed Cloudinary download link that works for 5 minutes (`download=true` saves the file instead of showing it). Sent with `Cache-Control: no-store` |
| `DELETE /api/attachments/:id` | `{ clientMutationId }` | `{ attachment: { id, cardId }, version }`; editors. A repeat gets the same answer |

An attachment is `{ id, cardId, boardId, fileName, mimeType, size, kind ('image' or 'file'), width, height, uploadedBy, createdAt, canDelete }`. Without the `CLOUDINARY_*` settings, uploads, confirms and links answer 503, and listing still works.

**Live updates:** confirming and deleting a file each raise the board version by one and send a board event through the board room, as comments do:
- `attachment:created` sends `{ attachment }`;
- `attachment:deleted` sends `{ attachmentId, cardId }`.

Starting an upload changes nothing visible, so it sends no event.

**Deleting and consistency.** An `Attachment` is `pending`, `ready` or `deleting`, and only `ready` ones are listed or linked:
- **Removing a file** makes it `deleting`, hides it for everyone, and deletes it from Cloudinary straight away. The record is removed only once Cloudinary confirms. Cloudinary's "not found" counts as removed, so a file already missing is fine.
- **If Cloudinary fails or times out,** the record stays and a cleanup job retries: after 30 s at first, doubling each time up to an hour. The last error is stored without any credential.
- **Deleting a card** makes its files `deleting` in the same all-or-nothing step, and the job deletes them.
- **Uploads never confirmed** expire after 70 minutes, which is past Cloudinary's one-hour signature validity. The job then deletes whatever was uploaded, under every resource type.
- **Across instances:** the job (`server/src/jobs/attachmentCleanup.js`, every minute, in every instance) takes each record with a two-minute lease, so two instances never work on the same file.

**Settings:** `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET` must be set together or not at all:
- with none, attachments are off;
- with only some, the server refuses to start, naming the missing ones and never printing a value;
- the startup log says `File attachments: on (Cloudinary).` or `off`.

**Tests:**
- **Automated:** `server/tests/api/attachments.test.js` and `server/tests/realtime/attachmentEvents.test.js` run against a stand-in Cloudinary over real HTTP (`server/tests/setup/fakeCloudinary.js`). It checks signatures as Cloudinary documents them. The normal test suite needs no Cloudinary account.
- **Browser:** `node tests/e2e-real/run.mjs` uploads from a real browser to that stand-in.
- **Against the real Cloudinary** (an external-service check that uses a little quota): `node server/tests/external/cloudinary.live.mjs` with the three settings in the environment.

### Due-date reminders

Each assignee of an open card gets a `due` notification shortly before its due date, as the mock's `"TND-127 is due in 3 days"`, and an email if they turned due-date emails on. There is no API: a job in every server instance does it (`server/src/services/dueReminderService.js`, started by `server/src/jobs/dueReminderScheduler.js`).

**Timing.**
- **Days.** By default 3 days before, 1 day before and on the due date: `"is due in 3 days"`, `"is due tomorrow"`, `"is due today"`. Nothing on other days.
- **Hour and time zone.** A due date is a calendar date with no time, so the days are counted in one time zone for everyone: by default UTC, from 08:00. Each reminder belongs to one calendar day, the due date minus its number of days, and is sent on that day from that hour, at the next run.
- **Never late.** A reminder whose day passed without being sent (no server running, every attempt failing) is not sent afterwards, so no reminder says something that is no longer true. A due date already passed gets nothing.
- **Settings.** Optional, read at startup, the same on every instance. An unusable value stops the server, naming the setting:

  | Variable | Default | Meaning |
  | --- | --- | --- |
  | `DUE_REMINDER_DAYS` | `3,1,0` | Days before the due date, comma-separated; up to 5 different whole numbers from 0 to 30 |
  | `DUE_REMINDER_HOUR` | `8` | The hour, 0 to 23, from which a day's reminders are sent |
  | `DUE_REMINDER_TIME_ZONE` | `UTC` | `UTC` or an IANA zone such as `Asia/Kolkata`. Abbreviations such as `IST` are refused: they are ambiguous |

  They are not in `server/.env.example` yet. The startup log says what is used, for example `Due-date reminders: 3, 1 and 0 days before the due date, from 08:00 UTC.`

**Who gets one, checked again just before the notification is written and again just before the email is handed over:**
- an assignee of the card, now; someone added later the same day gets that day's reminder at the next run;
- the card still exists, still has that due date, and is open: its list is not archived and is not a `done` list;
- the in-app preference for `due` is on (the default). Off means no reminder at all, so also no email, as for [notification emails](#notification-emails);
- they may open the board now, by the inbox's rule: the board's workspace is their active one, they are a member, and a Viewer only if the board is shared with them;
- for the email also: the `due` email preference is on (**off by default**) and the account is verified. The email is sent by the same pipeline and transport as assignment and mention emails. It has no actor, so no one is left out as "the person acting".

**Scheduler.** Each instance runs the job when it starts and then every minute; on one instance a run never starts while the previous one is going. The timer only says when to look: what exists and who sends it is decided in MongoDB. On shutdown the current run finishes before the database closes. Tests and `server/tests/scratch` run the job directly with a controlled clock.

**Never twice.** One `DueReminder` document per card, person, due date and number of days (`server/src/models/DueReminder.js`) makes every step safe with several runs or instances at once, and after a crash:
1. **Created once.** Its unique index lets one creation succeed; another instance's copy is a duplicate and is ignored.
2. **Claimed by one worker.** One atomic update gives it a lease (a random token and an end time, 2 minutes), only if no live lease is held. Every later step is a conditional update naming that lease and the expected status, so a worker whose lease ran out changes nothing. A worker that stopped (crash, restart, deploy) is replaced when its lease ends. Up to 5 attempts on its day.
3. **One notification.** The reminder moves to `notified` first; only then is the notification written, so no notification exists for a reminder that was dropped. Just before writing, the worker renews its lease (proving it still holds it, with a whole lease ahead) and checks the day with the clock of that moment. The notification's `_id` is fixed when the reminder is created, so writing it again, by a worker that took over, fails as a duplicate.
4. **Announced by its writer.** Only the worker whose write inserted the notification sends `notification:new`, after reading the reminder again: if another worker dropped it meanwhile (finished with a reason, or expired), the notification is removed unseen instead.
5. **Email at most once.** Checked once more, then moving the reminder to `sent` (conditional on the lease) decides who hands the email over.
6. **Days end.** A run marks reminders of past days `expired`, except one a live worker holds: that worker sees the day is over (it checks with the current clock, not the run's start) and ends it itself.

**Every interleaving is tested** (`server/tests/jobs/dueReminders.test.js`, "interleavings"): a worker paused right after claiming, after `notified`, after renewing its lease (with the card still open, and completed meanwhile), after writing, and before the email, each while another worker takes over and finishes; midnight while a worker holds a reminder; a slow worker renewing its lease; and a live lease that is never taken. Each ends with at most one notification, one announcement and one email.

**Changes before it is sent.** A new due date gets its own reminders, and those for the old one are dropped when they come up; the same for a removed due date, a completed or archived card, an assignee removed, or a deleted card. A reminder dropped because the card changed is made again if the card changes back the same day; one skipped because of the person (preference, access) stays skipped for that day. A reminder already sent is never sent again, even if the due date changes back.

**Multiple instances.** Every instance may run the job; MongoDB's single-document atomic updates decide, so no transaction, Redis or leader is needed, and a standalone server and a replica set (Atlas) behave the same. All instances must use the same `DUE_REMINDER_*` settings and clocks kept in time (NTP).

**Limitations.**
- **Email at most once.** As for assignment and mention emails, there is no email queue. The reminder is marked `sent` when the email is handed over; sending then runs in the background, so its outcome is not recorded on the reminder. An email Resend refuses (any HTTP error) or that times out (10 s) is logged with a masked address and the subject, and not retried; one lost because the server stopped right after claiming the email step is not logged. The in-app notification stays in every case.
- **Announcement at most once.** A worker that stops after writing the notification and before announcing it leaves it in the inbox only; the worker that takes over finds it written and does not announce it.
- **Pauses longer than a lease.** A worker paused for more than a whole lease (2 minutes) between renewing it and writing could still write; the re-read after writing removes the notification if the reminder was dropped meanwhile. Leases use each server's own clock: clocks must be kept in time.
- **Time zones: the server and the browser can disagree.** See [Due dates and time zones](#due-dates-and-time-zones-frontend-contract).
- **Up to about a minute late**, plus the run's own time; nothing is sent before the hour.
- **Card deletion** does not remove notifications (as for every other type); a reminder written while its card was being deleted stays in the inbox, and its email is not sent.
- **Records.** `DueReminder` documents are removed by MongoDB 35 days after they were created.
- **No index for the card query yet.** Each run looks for cards due on 3 dates. The `{ board, dueDate }` index cannot serve that (it starts with `board`), so MongoDB reads every card. Measured on 20,000 cards (60% with a due date): 20,000 documents examined without an index, 108 with one. Recommended for `Card` (to be agreed with its owner): `cardSchema.index({ dueDate: 1 })`. A partial index, `{ dueDate: 1 }` with `partialFilterExpression: { dueDate: { $type: 'string' } }`, is smaller (it leaves out cards without a due date) and the reminder query already includes `$type: 'string'` so it can use it; other queries would need that condition too. A compound index would not help: lists are read separately, and `assignees` is an array, so it cannot cover the query.
- **A durable email queue (future work).** Instead of handing the email straight to Resend: write an `EmailJob` document (recipient, message, an idempotency key such as the reminder's id, status, attempts, next attempt) in the same step that marks the reminder `sent`; a worker claims jobs with the same lease pattern, sends with Resend's `Idempotency-Key` header set to that key (so a retry after a crash is not delivered twice within Resend's window), retries refusals and timeouts with backoff, gives up after a few attempts, and records the outcome. That gives at-least-once handover with duplicates suppressed by the provider; the same queue would serve assignment, mention and invitation emails.

#### Due dates and time zones (frontend contract)

A due date is a calendar date with no time or zone (`"2026-12-05"`), on both sides. What "today" is differs:

| | Server (reminders) | Frontend |
| --- | --- | --- |
| Today | The date in `DUE_REMINDER_TIME_ZONE` (default UTC) | The browser's local date (`todayISO()` in `client/src/lib/dates.js`); 2026-12-01 in mock mode |
| Where | Reminder days, the words "today", "tomorrow", "in 3 days" | "Overdue", "Today"/"Tomorrow" on Home, the "soon" mark (2 days or fewer) on board cards, "Due this week" |
| Words fixed | When the notification is written: "is due tomorrow" stays, also the next day | Worked out each time the page is drawn |

So, for example, with the default UTC and a browser in Hawaii (UTC-10): the reminder at 08:00 UTC on Dec 4 is 22:00 on Dec 3 there, and says "is due tomorrow" for a card due Dec 5, while Home shows that card as "Dec 5", not "Tomorrow". With `DUE_REMINDER_TIME_ZONE=Asia/Kolkata`, a browser in India always agrees. Separately, the Inbox puts a notification under "Today" by comparing the UTC date of `createdAt` with the browser's local date, so in India one written between 00:00 and 05:30 is shown under "Earlier" (for every notification type, not only reminders).

Recommended contract for a future frontend change (not made; `client/src` is unchanged):
1. **Due dates stay floating calendar dates** (`YYYY-MM-DD`), compared as strings; never converted to an instant.
2. **One reference time zone decides "today"** for both sides: first a workspace time zone (an IANA name, sent with `GET /api/workspace`), used by the reminder job and by `todayISO()` through `Intl`; later, if needed, each person's own zone (saved from `Intl.DateTimeFormat().resolvedOptions().timeZone`), with reminders worked out per person.
3. **Relative words are worked out when shown, not stored**: `due` notifications also carry `dueDate` (and `daysBefore`), and the inbox shows "Due Fri, Dec 5" or a label computed then, keeping `text` for older clients.
4. **Instants are grouped by their local date**: the Inbox converts `createdAt` to the reference zone before comparing it with today.

### Access requests: `POST /api/access-requests`

"Ask for access" on the 403 page (`ForbiddenPage`) sends `{ page }`, the name of the page the person's role may not open, for example "Settings", or "This board" for a Viewer on a board not shared with them. It follows the mock (`client/src/mocks/handlers/workspaces.js`) exactly.

- **`page`:** read as the mock reads it. Any value becomes a string (`null` or missing becomes `""`, `42` becomes `"42"`), is trimmed, then cut to 40 characters. An empty page is allowed, and other fields are ignored. Nothing is refused for its content.
- **Who is notified:** every **owner** of the person's active workspace, except the person asking, gets a `role` notification `"asked for access to <page>"`.
  - The notification has `actorId` the person asking, and `boardId`, `cardId` and `quote` null.
  - It is sent as `notification:new` to the owner's open tabs once written.
  - Admins, members and Viewers are never notified. Neither is an owner whose in-app preference for role notifications is off.
- **Nothing else is stored.** There is no access-request record, nothing to review, approve or refuse, and no email. Each request notifies again; like the mock, there is no de-duplication and no limit beyond the general API rate limit.
- **Answer:** 200 with `data: null`, also when no owner was notified.
- **Errors:**

  | Status | When |
  | --- | --- |
  | 401 | No session |
  | 403 "Verify your email before continuing." with `data.unverified: true` | An unverified account |
  | 403 "Join a workspace first." | No workspace, for example after being removed from it |
  | 400 "Request body is not valid JSON" | Malformed JSON |

- **All or nothing.** With several owners, the notifications are written in one transaction where the database supports it; otherwise those already written are removed again if a later one fails.
- **Differences from the mock:**
  - The mock does not require a verified account; the server does, as for every other write.
  - With an empty page, the mock's text ends in a space (`"asked for access to "`). The `Notification` model trims stored text, so the server stores `"asked for access to"`.

### Client requirements: writes, versions and repeats

- **Mutation ids.** Board, list, card and comment writes (the rows above with `clientMutationId`) carry a new id per change. A write that got no response is sent again with the **same** id. Other writes do not send one.
- **Repeats.** The client relies on the server recognising a repeat: the same signed-in person sending the same `clientMutationId` must get the original result back without the change happening twice. The mock does this, refuses the same id with a different request (409), checks access again before answering, and lets a failed request be repeated.
- **Order.** The client never sends a write to a card before its previous write to that card has an answer, and list writes wait for everything before them.
- **Client ids.** New lists and comments are created with an id chosen by the client. The server must refuse an id that already exists.
- **Board version.** Every change to a board's lists, cards or comments raises `board.version` by exactly one per event it sends. The client only trusts events and full loads for the version, never write responses. When it sees a jump of more than one, it reloads the board.
- **Positions.** A card's position is the midpoint of its neighbours. When gaps get too small, the server renumbers the list and sends one `card:moved` with `rebalanced`.
- **Conflicts.** Last writer wins. The client shows the other person's version and explains what changed using `previous`.

### Client requirements: Socket.io

**On the real server (so far).** Socket.io runs on the API's own HTTP server (`server/src/realtime/`). With Redis connected, the main namespace uses the Redis Streams adapter, so broadcasts reach every instance's sockets; otherwise rooms are in this process's memory. The API still runs as one instance (see [Redis: connection, real-time and limits](#redis-connection-real-time-and-limits)).

- **Connecting.** A connection needs the same valid access token, active sign-in and verified account as the API. The server ends it when the token expires, and the client then refreshes and reconnects.
- **Rooms.** Each connection is placed in its own `user:<id>` room (reserved for notifications). `board:join` checks access afresh on every join, using the same rules as `GET /api/boards/:id`, and acknowledges `{ version }` or `{ error: { status, message } }` with the mock's messages.
- **One deviation from the mock.** A board in another workspace is refused with **404**, not 403, so a refusal never reveals that a board exists elsewhere. The client hides the board on either.
- **Events sent so far.** `card:created`, `card:updated` (with `previous`), `card:moved` (plus the second, renumbering event with no `clientMutationId` and the next version) and `card:deleted`, `list:created` and `list:updated` (see [Lists](#lists-post-apiboardsidlists-and-patch-apilistsid)), `comment:created`, `comment:updated` and `comment:deleted` (see [Comments](#comments-apicardsidcomments-and-apicommentsid)), and `list:moved { reload: true }` after a template is applied. They are sent only after the change has committed, only by the first successful request (never for a repeated `clientMutationId` or a failed change), and to the sender too.
- **Who receives them.** Each socket in the board's room, but only if its person may still open the board when the event is sent (active workspace, membership, and for a Viewer, sharing). A socket whose access has ended is also removed from the room.
- **Notifications.** `notification:new` carries the notification in the shape of `GET /api/notifications` (`{ id, userId, type, actorId, boardId, cardId, text, quote, createdAt, read }`). It is sent to the recipient's own `user:<id>` room only, so every tab they have open gets it, after the change that created it has committed, once per stored notification, and never for a repeat or a failed change. Today that is the `assignment` notification from editing a card's assignees, and the inviter's `role` notification when an invitation is accepted.
- **Revoked sign-ins.** Each connection is also in a room for its sign-in (session family). Revoking a sign-in ends its connections at once: logging out (or a reused refresh token) ends that sign-in's tabs, and a password reset ends every sign-in of the person, as the API already does. The client then fails to refresh and signs out.
- **Presence.** `presence:update` is implemented; see [Presence on the real server](#presence-on-the-real-server) below.
- **Not sent.** Lists are never deleted or reordered, in the mock either, so `list:deleted` and a reordering `list:moved` are never sent.

**Board versions never go back down.** When a change fails, the version it raised is kept, so no version number is ever handed out twice; clients treat the gap like a missed event and reload the board.

**Without a Socket.io server** (for example a backend that has none), the first polling request gets 404. The client then stops trying, shows "Live updates off", and sends writes straight over HTTP instead of queueing them for a socket that will never connect. Any other socket failure is treated as a lost connection, as before: writes wait and replay after the room is rejoined.

Connects to `VITE_SOCKET_URL` with `withCredentials` and `auth: { token }`, where `token` is the current access token. It is read again before every connection attempt.

When the server refuses or closes a connection, the client gets a new access token from `/auth/refresh` and connects again, with increasing delays. If the refresh returns 401, the tab signs out.

| Event | Direction | Payload |
| --- | --- | --- |
| `board:join` | client → server, with acknowledgement | `{ boardId }` |
| `board:leave` | client → server | `{ boardId }` |
| `card:created`, `card:updated` | server → room | `{ card }`; `card:updated` adds `previous` (old values of the changed fields) |
| `card:moved` | server → room | `{ card, fromListId }`, or `{ rebalanced: [{ id, position }] }` |
| `card:deleted` | server → room | `{ cardId }` |
| `list:created`, `list:updated` | server → room | `{ list }` |
| `list:moved`, `list:deleted` | server → room | anything; the client reloads the board |
| `comment:created`, `comment:updated`, `comment:deleted` | server → room | `{ comment }` |
| `presence:update` | both ways | `{ userId, tabId, boardId, cardId, location, hello?, left? }` |
| `notification:new` | server → one person | a notification |
| `error` | server → client | `{ message }`, shown as a message |

Board, list, card and comment events also carry `{ boardId, version, actorId, clientMutationId }`. A tab ignores the content of events carrying an id it issued itself, but still counts their version, so the server must send each event to the sender too.

- **`board:join` acknowledgement.** `{ version }` when joined. If none arrives within 5 seconds, the client shows Offline and retries. Any other answer counts as a failure, except a refusal, which hides the board (see open decisions).
- **Reconnecting.** The client rejoins the board on screen, reloads only when the version differs, then sends its unsent writes one at a time in order.
- **Presence.** The client sends `hello: true` when it connects so others answer with where they are, and `left: true` when the page closes.

#### Presence on the real server

Implemented in `server/src/realtime/presence.js`. Presence is per workspace and per tab, and lives in the memory of the one server instance.

**Payloads.** The same event goes both ways:

| Direction | Fields |
| --- | --- |
| client → server | `boardId` (string, a 24-character board id, or null), `cardId` (string, a card's display id such as `TND-142`, or null), `hello` (`true`, optional), `left` (`true`, optional). Anything else, including `userId`, `tabId` and `location`, is ignored |
| server → client | `userId` (string), `tabId` (string, `tab_<uuid>`), `boardId` (string or null), `cardId` (string or null), `location` (string), and `left: true` when that tab has gone. `hello` is never sent on |

**Nothing about identity or place comes from the client.**
- **Who.** `userId` is the person of the verified connection.
- **Which tab.** `tabId` is made by the server for each connection, so a reload or reconnect is a new tab.
- **Where.** The server writes `location` in the client's own wording: `Viewing <cardId>`, `On <board name>` or `Online`.
- **Checks.** A board must pass the same access check as `GET /api/boards/:id`, and a card must be on that board. Anything that fails a check is shown as `Online`, with `boardId` and `cardId` null.

**Who sees an entry.**
- **Recipients.** A tab is shown in its person's active workspace once it has sent a valid update. Its entries go to the other tabs of that workspace, never back to the sender. The client merges a person's tabs, so someone with several tabs open appears once.
- **Checked at every send.** Every entry, `left` and snapshot goes only to people who, at that moment, are members of the workspace and have it active.
- **Ex-members.** People who no longer are receive nothing. Their tabs are taken out of the workspace as soon as this is noticed, and the remaining members get their `left`.
- **Board places.** A place on a board goes in full only to people who may open that board now: members, or a Viewer the board is shared with. Other members get the same entry with `boardId` and `cardId` null and `location: "Online"`.

**`hello` and `left`.**
- **`hello`.** The server handles the update, then answers that one connection with a snapshot: one entry per other tab shown in the workspace, filtered by the same rules. The `hello` itself is not passed on.
- **`left`.** A tab leaves on `left: true` or when its connection ends, whichever comes first. The others get `{ ..., boardId: null, cardId: null, location: "Online", left: true }` once, and never anything about that tab after it.

**Order and limits.**
- **Rate limit.** Each connection may send 10 updates a second on average, with bursts of up to 20. Updates over the limit, and payloads that are not objects, are dropped and never passed on.
- **Order.** Each connection's updates are handled one at a time in the order they arrived. What the server sends about a tab goes out in that order too, so a slow check cannot let an older place overwrite a newer one.
- **No repeats.** An update that changes nothing (same workspace, board, card and location) is not sent again. A `hello` is still answered.
- **Changing workspace.** The active workspace is checked on every update. When it has changed, the tab leaves the old workspace, whose members get its `left`, and is shown in the new one.

**Ending and reconnecting.**
- **Closing a tab.** The client sends `left`, and the disconnect is noticed at once.
- **Losing the network.** The Socket.io heartbeat uses its defaults: a ping every 25 s, with 20 s to answer. A tab that loses its network is removed 20 to 45 s later; 24 s was measured in the browser check.
- **Sign-ins ending.** Token expiry, logout and password reset end the connections through the existing mechanisms (see Revoked sign-ins above), so each affected tab sends `left` once.
- **Reconnecting.** A reconnect is a new connection with a new `tabId`. The old entry has already been removed, and the client's `hello` brings the snapshot back, so no stale duplicates remain.

**Limitations.**
- **Memory only, one instance.** Presence is not stored, and each instance keeps only its own tabs. With the Redis adapter, presence broadcasts reach other instances' sockets, but snapshots still come from one instance's memory, so presence is not correct with several instances until its shared design is built (Phase C, `docs/redis-plan.md`). A restart drops all presence until clients reconnect and announce themselves again.
- **Detecting lost access.** Losing membership, the active workspace or access to a board is noticed at the next send or snapshot in that workspace, or at the person's own next update. Until then others keep showing that person's last entry, but nothing new is sent to them.
- **Database reads.** Each send reads membership, and board access for a board place, from the database.

**Verified** by `server/tests/realtime/presence.test.js` (41 tests). It was also checked in separate real browsers for an owner, a member and a Viewer, against a scratch database (see [Browser checks against a scratch database](#browser-checks-against-a-scratch-database)). Covered:
- each person sees the others and not themselves;
- board and card places reach only people who may open the board, with nothing about it reaching the Viewer, on screen or over the wire;
- several tabs show as one person;
- closing tabs, logging out and resetting a password remove the person;
- losing the network removes them, and reconnecting restores them once.

### Open decisions for Tirth and Aadarsh

| Decision | What the frontend currently assumes |
| --- | --- |
| Shape of a refused `board:join` | `{ error: { status: 403 or 404, message } }`. The mock uses this as a proposal |
| How long the server remembers `clientMutationId`s, and where | The mock keeps the latest 500 |
| Whether repeats return the original status and body exactly | Yes, in the mock |
| Whether the server checks the payload of a repeat | The mock refuses a different payload with 409 |
| Whether `presence:update` is trusted from clients | Decided: no. The server sets `userId`, `tabId` and `location` itself (see Presence on the real server) |
| Who sends `left` when a tab crashes | Decided: the server, on disconnect |
| Who may see a person's `location` | Decided: only people who can open that board, as in the mock; other members see `Online` |
| How role changes reach open tabs | The server sends `workspace:member-updated` and `workspace:member-removed` (see [Members](#members-patch-and-delete-apiworkspacemembersuserid)); the frontend applies them to open tabs (`client/src/services/realtime/connection.js`) |
| What 429 and 5xx mean for an edit | Currently the edit is undone. Retrying instead is deferred (review item C10) |
| What happens to unsent writes when a session ends | They are dropped. Keeping them is deferred (C12) |
| Rate limit | The server limits each IP to 300 requests per 15 minutes, which a team on one network may reach |
| Logout when the refresh cookie belongs to someone else | Not handled. The cookie belongs to the browser, so the server decides whose session ends |
| How member `color` is sent | Currently a CSS value such as `var(--user-1)` |

### End-to-end tests

With `npm run dev` running (mock mode) in one terminal, run from `client/` in another:

| Command | Purpose |
| --- | --- |
| `npm run test:e2e -- --browser edge` | Run all specs (or `--browser chrome`) |
| `npm run test:e2e:open` | Open the Cypress app |

| Spec | Covers |
| --- | --- |
| `tests/e2e/coreFlow.cy.js` | Log-in to notification, boards, cards, roles |
| `tests/e2e/regressions.cy.js` | Every issue found in the pre-commit review |
| `tests/e2e/buildConfig.cy.js` | Mock and real API selection |

## Backend Testing

Run from `server/`. Tests do not need a running server, a `.env` file or any external service.

| Command | Purpose |
| --- | --- |
| `npm test` | Run all tests once |
| `npm run test:watch` | Re-run tests affected by uncommitted changes |
| `npm run test:coverage` | Run all tests and write a report to `server/coverage/` |

To run one file, use `npm test -- tests/api/health.test.js`.

Tests never connect to a real Redis: the setup blanks `REDIS_URL`, and the Redis code is tested against stand-ins (see [Redis: connection, real-time and limits](#redis-connection-real-time-and-limits), which also records the checks run against a real Redis).

API tests belong in `server/tests/api/`, one `<resource>.test.js` file per resource. Shared test setup is in `server/tests/setup/`. Add every new server environment variable to `server/.env.example`, because the test setup uses that list to keep real credentials out of tests.

### Browser checks against a scratch database

To try the real API in a browser without touching a real database, start it with `server/tests/scratch/startScratchServer.js`. Normal startup (`npm run dev`, `npm start`) does not use it.

```bash
# from server/, with a disposable MongoDB (for example a local or in-memory one)
SCRATCH_MONGODB_URI="mongodb://127.0.0.1:<port>/syncspace-presence-scratch" PORT=5055 CLIENT_URL=http://localhost:5174 node tests/scratch/startScratchServer.js
```

- **The guard.** `server/tests/scratch/scratchDatabase.js` runs before any database code is loaded, and accepts only the database named `syncspace-presence-scratch`.
- **What it refuses.** A missing or unreadable connection string, one with no database name, `syncspace-dev`, development, production and staging names, and every other name. A refusal exits with code 1 and never falls back to `MONGODB_URI` from `server/.env`.
- **After connecting.** It checks the name of the database that actually opened.
- **What it prints.** Only the database name and the guard's result, never the connection string.
- **Settings it sets itself.** It runs in development mode with `RESEND_API_KEY` and `EMAIL_FROM` blank, so emails stay in `GET /api/dev/emails` and are never sent, with a new random token secret on every run. `server/.env` cannot override these.
- **Its tests.** `server/tests/scratch/scratchDatabase.test.js`.

## Development Status

- **Frontend, working against mocks:** log in, sign up, password reset, email verification and invitations; onboarding; Home; board list; Kanban board and table; card details; comments and mentions; presence, offline queue and conflicts; inbox and notifications; light, dark and system themes
- **Frontend, built since:** My Tasks (`/tasks`), Activity (`/activity`, the latest 12 changes), Members, and search in the command palette (all boards: cards, comments and notes).
- **Frontend, notes:** Notes (`/notes`) with live editing, cursors, history and restore.
- **Frontend, attachments:** files on a card (the card's Files section), with upload progress, previews, opening, downloading, removal and live updates.
- **Frontend, not built yet** (marked Preview in the app): calendar, timeline, integrations, monitoring, AI summaries, landing and About
- **Backend, implemented** (MongoDB through Mongoose, with transactions where the database supports them and an undo path otherwise):
  - **Accounts:** sign-up, email verification and resend, log-in with lockout, refresh-token rotation, logout, password reset, `GET /api/auth/me`. Account emails are limited per account and sent in the background (see [Account emails and links](#account-emails-and-links)).
  - **Workspaces:** creating one (onboarding), the current workspace with its members, sending invitations, reading, declining and accepting invitation links, asking the owners for access, and changing roles, removing members and leaving (the Members screen).
  - **Boards, lists and cards:** board list, details, creation and templates; adding, renaming, archiving and unarchiving lists; adding, editing, moving and deleting cards; listing, adding, editing and deleting comments, with mentions; sharing boards with Viewers and revoking it (the board's Share dialog). Every write uses repeat-safe `clientMutationId`s and board versions.
  - **Activity and notifications:** card and comment activity, Home's My cards and activity, notifications (listing, marking read, marking all read) with `assignment`, `mention`, `comment` and `role` notifications, notification preferences (reading and saving), and email for `assignment` and `mention` notifications (see [Notification emails](#notification-emails)); [due-date reminders](#due-date-reminders), in-app and by email, from a job in every instance.
  - **Socket.io:** sign-in checks, board rooms, board events, `notification:new`, live presence, and ending connections when a sign-in is revoked.
  - **Health and readiness:** `GET /api/health` and `/api/health/ready`.
  - **Redis (optional):** the shared connection with retries, stalled-connection handling and health reporting; the Socket.io Redis Streams adapter (main namespace); rate limits shared through Redis, with the email-sending ones failing closed; and the email protections (per account for account emails, per workspace, invitation resend wait, assignment and mention caps). See [Redis: connection, real-time and limits](#redis-connection-real-time-and-limits).
- **Backend, not built yet:** every endpoint the frontend calls now has a server route. Email for `comment` and `role` notifications is not built. Search covers cards, comments and notes. Live notes are built. Attachments are built against Cloudinary's REST API; the check against a real Cloudinary account is still outstanding. There is no API for switching workspaces, and none in the mock either. Running several API instances is not supported yet: presence and live notes are not shared between instances, WebSocket-only transport is not built, and Redis is not set up on Render, so the API runs as one instance. Deployment and CI are configured but have not run yet.
- **Testing:**
  - **Backend:** Jest, Supertest, in-memory MongoDB (standalone and replica set) and real Socket.io clients.
  - **Frontend:** Cypress, against the mock only.
  - **Browser checks:** checks against the real API use the scratch database (see [Browser checks against a scratch database](#browser-checks-against-a-scratch-database)).
