# syntax=docker/dockerfile:1.7
# SyncSpace web app: the Vite production build served by Nginx, which also forwards /api and
# /socket.io to the API (infra/nginx/default.conf.template), so the browser sees one origin.
# Build from the repository root:
#   docker build -f infra/docker/client.Dockerfile \
#     --build-arg VITE_API_URL=https://app.example.com/api \
#     --build-arg VITE_SOCKET_URL=https://app.example.com -t syncspace-web .
# VITE_* values end up in the browser bundle: they are public addresses, never secrets.
# A production build always uses the real API (client/buildConfig.js), never the mocks.

ARG NODE_VERSION=22.24.0

FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /app
# Cypress is a development tool; its 500 MB binary is not needed to build.
ENV CYPRESS_INSTALL_BINARY=0
COPY client/package.json client/package-lock.json ./
RUN npm ci
COPY client/ ./
ARG VITE_API_URL
ARG VITE_SOCKET_URL
# client/buildConfig.js refuses a build without both; this says so before the build starts.
RUN test -n "$VITE_API_URL" && test -n "$VITE_SOCKET_URL" \
  || (echo "Set the VITE_API_URL and VITE_SOCKET_URL build arguments." >&2 && exit 1)
RUN VITE_API_URL="$VITE_API_URL" VITE_SOCKET_URL="$VITE_SOCKET_URL" npm run build

FROM nginx:1.27-alpine AS web
# The official image fills ${API_UPSTREAM} in templates when it starts.
ENV API_UPSTREAM=http://api:5000
COPY infra/nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY infra/nginx/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
