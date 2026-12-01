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

- **Frontend:** React + Vite + JavaScript, React Router, Axios
- **Styling:** Tailwind CSS v4
- **State management:** Zustand (installed; no stores yet)
- **Backend:** Node.js + Express + JavaScript (ES modules)
- **Backend testing:** Jest + Supertest

### Planned

- **Drag and drop:** dnd-kit
- **Rich text editor:** TipTap
- **Collaboration:** Yjs
- **Database:** MongoDB Atlas + Mongoose
- **Real-time:** Socket.io
- **Cache:** Redis
- **File storage:** Cloudinary
- **Deployment:** Render
- **DevOps:** Docker + GitHub Actions + Nginx
- **End-to-end and load testing:** Cypress + k6

## Getting Started

### Requirements

- Node.js 20.19+ (20.x), 22.12+ (22.x), or 24+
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

The template defaults are enough to run the project locally. The server currently uses only `NODE_ENV`, `PORT` and `CLIENT_URL`; the other server variables are reserved for later features and can stay empty. Never commit real `.env` files.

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
| `client/` | `npm run build` | Create a production build |
| `client/` | `npm run preview` | Serve the production build locally |

## Backend Testing

Run from `server/`. Tests do not need a running server, a `.env` file or any external service.

| Command | Purpose |
| --- | --- |
| `npm test` | Run all tests once |
| `npm run test:watch` | Re-run tests affected by uncommitted changes |
| `npm run test:coverage` | Run all tests and write a report to `server/coverage/` |

To run one file, use `npm test -- tests/api/health.test.js`.

API tests belong in `server/tests/api/`, one `<resource>.test.js` file per resource. Shared test setup is in `server/tests/setup/`. Add every new server environment variable to `server/.env.example`, because the test setup uses that list to keep real credentials out of tests.

## Development Status

The frontend and backend foundations are in place:

- **Frontend:** base layout, home page, not-found page and API client
- **Backend:** Express app with security middleware, error handling and `GET /api/health`
- **Testing:** Jest and Supertest, with tests for the health endpoint

Authentication, the database, boards, live documents and real-time features are not implemented yet.
