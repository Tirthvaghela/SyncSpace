# CLAUDE.md

Rules for everyone, human or AI, working in this repository.

## Project

- **Name:** Real-Time Collaboration Platform (Project Management + Live Docs)
- **Company:** Weintern
- **Team:** Team 3 – MERN + DevOps
- **Duration:** 25 days
- **Repository:** one GitHub repository containing both frontend and backend
- **Status:** the frontend and the backend are implemented and tested: accounts, workspaces and
  invitations, boards, lists, cards, comments, notifications and due-date reminders, search,
  live notes, file attachments, real-time board events and presence. The server has health and
  readiness checks, structured logs, request IDs and a token-protected metrics endpoint.
  - Awaiting external verification: file attachments use Cloudinary's REST API and are tested
    against a stand-in; a run against a real Cloudinary account is still outstanding.
  - Configured, not yet run on a real platform: Docker, Nginx, CI and Render.
  - Redis (Redis Phase B, optional, `REDIS_URL`): built and tested, and checked against a real
    Redis 7.0.15. It covers the shared connection, the Socket.io Redis Streams adapter (main
    namespace), rate limits shared through Redis with the email-sending ones failing closed, and
    the email protections. Not built yet: presence and live notes shared between instances, and
    WebSocket-only transport. Redis on Render is not set up or tested. Until those are done, the
    API runs as one instance and multi-instance real-time is not supported. Details:
    README.md ("Redis: connection, real-time and limits") and docs/redis-plan.md.

  The API and socket contract, and what is not built yet, are in README.md ("Development
  Status")

## Technology Stack

| Area | Technology |
| --- | --- |
| Frontend | React + Vite + JavaScript |
| Styling | Tailwind CSS |
| State management | Zustand |
| Drag and drop | dnd-kit |
| Rich text editor | TipTap |
| Collaboration | Yjs |
| Backend | Node.js + Express + JavaScript |
| Database | MongoDB Atlas + Mongoose |
| Real-time | Socket.io |
| Cache and scaling | Redis (node-redis): shared rate limits, email protections and the Socket.io Redis Streams adapter; optional. Several instances not supported yet (presence and live notes are Phase C) |
| File storage | Cloudinary through its REST API, no SDK (implemented; real-account check outstanding) |
| Deployment | Render |
| DevOps | Docker + GitHub Actions + Nginx |
| Observability | Structured JSON logs, request IDs, token-protected metrics (no external service) |
| Testing | Jest + Supertest + Cypress; load test: a Node Socket.io script (replaces k6) |

## Repository Structure

| Path | Purpose |
| --- | --- |
| `client/public/` | Static files served as-is |
| `client/src/assets/` | Images, icons and fonts imported by the frontend |
| `client/src/app/` | Router, providers and route guards |
| `client/src/components/` | Reusable UI components shared across features |
| `client/src/features/` | Feature-specific UI and logic |
| `client/src/services/` | API, socket and real-time clients; the only place API calls are made |
| `client/src/stores/` | Zustand stores |
| `client/src/lib/` | Frontend helpers, including the `can()` permission check |
| `client/src/mocks/` | Mock backend for development; never part of a real build |
| `client/src/styles/` | Global styles |
| `server/src/config/` | Environment and external service configuration |
| `server/src/middleware/` | Express middleware |
| `server/src/modules/` | Domain-specific backend code not shared across domains |
| `server/src/models/` | Mongoose models |
| `server/src/routes/` | Express route definitions |
| `server/src/controllers/` | Request and response handling |
| `server/src/services/` | Business logic |
| `server/src/realtime/` | Socket.io and Yjs server code |
| `server/src/utils/` | Backend helpers |
| `server/src/validators/` | Request validation schemas |
| `server/src/jobs/` | Background jobs |
| `server/tests/` | Backend tests (Jest + Supertest) |
| `infra/docker/` | Docker configuration |
| `infra/nginx/` | Nginx configuration |
| `.github/workflows/` | GitHub Actions workflows |
| `docs/` | Project documentation |
| `tests/e2e/` | End-to-end tests (Cypress) against the mock backend |
| `tests/e2e-real/` | Browser tests (Cypress) against the real backend; run locally, not in CI yet |
| `tests/load/` | Load and real-time latency test (Node and Socket.io) |

## Project Rules

### Language and frameworks

- JavaScript only. No TypeScript.
- Use ES modules (`import` / `export`) consistently. No CommonJS.
- Frontend uses React and Vite.
- Backend uses Node.js and Express.
- MongoDB access goes through Mongoose.
- Zustand manages frontend global state.

### Code quality

- Keep components reusable and maintainable.
- Keep API calls inside the frontend services layer (`client/src/services/`).
- Write tests for new backend functionality.
- Follow consistent naming conventions (see below).
- Avoid unnecessary dependencies.
- Do not build advanced features before the MVP works.

### Security

- Validate incoming API requests.
- Enforce role-based permissions on the backend.
- Never trust frontend permission checks alone.
- Never expose secrets or credentials in code, logs, API responses or commits.
- Never commit real `.env` files. Only `.env.example` files are tracked.
- Never put secrets in `VITE_` variables; Vite exposes them to the browser.

### Naming conventions

| Item | Convention | Example |
| --- | --- | --- |
| React component files | PascalCase | `BoardCard.jsx` |
| Hooks | camelCase with `use` prefix | `useBoard.js` |
| Other JavaScript files | camelCase | `formatDate.js` |
| Mongoose model files | PascalCase, singular | `Project.js` |
| Variables and functions | camelCase | `getBoardById` |
| Constants | UPPER_SNAKE_CASE | `MAX_FILE_SIZE` |
| Environment variables | UPPER_SNAKE_CASE | `MONGODB_URI` |
| REST paths | kebab-case, plural nouns | `/project-members` |

The examples only illustrate naming; they do not describe existing code.

## Team Ownership

1. Tirth Vaghela – Backend APIs and Authentication
2. Priyanka Awachar – Frontend: Boards and Drag-and-Drop UI
3. Aadarsh Tripathi – Real-Time Features and Live Notes
4. Mimansa Narendra Patle – Database Design, Search and Testing
5. Manish Sunil Chaudhari – DevOps: Docker, CI/CD and Monitoring

Coordinate with the owner before changing code in another member's area.

## Git Rules

- `main` is the stable branch.
- Use feature branches. Suggested prefixes: `feature/`, `fix/`, `chore/`, `docs/`, `test/`.
- Submit Pull Requests.
- Run tests before merging.
- Use meaningful commit messages in the form `type: summary`, with types such as
  `feat`, `fix`, `docs`, `test`, `refactor` and `chore`.
- Do not directly push to `main`.

## Architecture Rules

- Frontend and backend remain separate. They share no source code and communicate
  only over the network.
- REST APIs handle standard application operations.
- Socket.io handles real-time board events and notifications.
- Yjs handles collaborative document editing.
- Redis carries Socket.io broadcasts between server instances (main namespace) and shared rate
  limits, when `REDIS_URL` is set. It is optional: without it everything stays in one process.
  Until presence and live notes are shared too (Phase C), the API runs as one instance.
- MongoDB stores persistent application data.
- Cloudinary handles file storage.

## Claude Code Instructions

- Read CLAUDE.md before starting future tasks.
- Work only on the requested task.
- Do not silently modify unrelated files.
- Do not install dependencies unless specifically asked.
- Do not generate placeholder application functionality.
- Explain files created and modified.
- Report errors honestly.
- Never claim tests passed without actually running them.
