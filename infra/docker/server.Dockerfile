# syntax=docker/dockerfile:1.7
# SyncSpace API (Express + Socket.io + the due-date reminder job), production image.
# Build from the repository root:
#   docker build -f infra/docker/server.Dockerfile -t syncspace-api .
# server.Dockerfile.dockerignore (next to this file) keeps .env files, tests and node_modules out.
# Configuration comes only from the environment at run time (README, "Set up the environment");
# the image contains no secrets and no .env file.

ARG NODE_VERSION=22.24.0

# Production dependencies only. argon2 ships prebuilt Linux binaries, so no compiler is needed.
FROM node:${NODE_VERSION}-bookworm-slim AS deps
WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=5000
WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node server/package.json ./
COPY --chown=node:node server/src ./src
# The image's own unprivileged user.
USER node
EXPOSE 5000
# Liveness only: /api/health never depends on the database, so a database outage does not mark
# the process unhealthy (readiness, /api/health/ready, is for load balancers and deploys).
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/api/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# src/lifecycle.js closes Socket.io, the reminder job and MongoDB on SIGTERM (docker stop).
STOPSIGNAL SIGTERM
CMD ["node", "src/server.js"]
