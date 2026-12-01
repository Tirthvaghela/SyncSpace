# CLAUDE.md

Rules for everyone, human or AI, working in this repository.

## Project

- **Name:** Real-Time Collaboration Platform (Project Management + Live Docs)
- **Company:** Weintern
- **Team:** Team 3 – MERN + DevOps
- **Duration:** 25 days
- **Repository:** one GitHub repository containing both frontend and backend
- **Status:** frontend and backend foundations exist, with backend API testing set up;
  no product features are implemented yet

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
| Cache | Redis |
| File storage | Cloudinary |
| Deployment | Render |
| DevOps | Docker + GitHub Actions + Nginx |
| Testing | Jest + Supertest + Cypress + k6 |

## Repository Structure

| Path | Purpose |
| --- | --- |
| `client/public/` | Static files served as-is |
| `client/src/assets/` | Images, icons and fonts imported by the frontend |
| `client/src/components/` | Reusable UI components shared across features |
| `client/src/features/` | Feature-specific UI and logic |
| `client/src/layouts/` | Page layouts |
| `client/src/pages/` | Route-level pages |
| `client/src/routes/` | Frontend route definitions and guards |
| `client/src/services/` | API and socket clients; the only place API calls are made |
| `client/src/store/` | Zustand stores |
| `client/src/hooks/` | Reusable React hooks |
| `client/src/utils/` | Frontend helpers |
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
| `tests/e2e/` | End-to-end tests (Cypress) |
| `tests/load/` | Load tests (k6) |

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
- Redis supports scalable Socket.io communication.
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
