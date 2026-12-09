# syntax=docker/dockerfile:1
#
# Two-stage build. The runtime image contains only production dependencies,
# compiled JavaScript and a Chromium build that Playwright can launch as the
# non-root "node" user. It installs no TypeScript toolchain.
#
# Build:  docker build -t crawl-job .
# Run:    docker run --rm --env-file .env -v "$PWD/storage:/app/storage" crawl-job
#
# There is no HTTP server in this process (see docs/adr/0001), so the image
# declares no EXPOSE and the container healthcheck is the preflight probe.

ARG NODE_VERSION=22.23.1

# ─── Build stage ─────────────────────────────────────────────────────────────
FROM node:${NODE_VERSION}-slim AS builder

WORKDIR /app

# Native modules (pg is pure JS, but keep the toolchain for optional deps).
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
# Dev dependencies are required here because tsc is a dev dependency.
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src/ ./src/
RUN npx tsc

# ─── Runtime stage ───────────────────────────────────────────────────────────
FROM node:${NODE_VERSION}-slim AS runtime

ENV NODE_ENV=production \
    CRAWLEE_LOG_LEVEL=INFO \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

COPY package.json package-lock.json ./
# Production dependencies only, then the browser build (as root, into a shared
# path) so the non-root runtime user can launch it.
RUN npm ci --omit=dev --ignore-scripts \
    && npx playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/dist/ ./dist/

# The official Node images already provide the unprivileged "node" user.
RUN mkdir -p /app/storage && chown -R node:node /app /ms-playwright
USER node

# Fail the build early if the image cannot boot (no network or DB contacted).
RUN node dist/utils/preflight.js

# The same probe the host and the scheduler run, so "healthy" means one thing
# everywhere. It checks the installation and, when CRAWL_JOB_HEALTHCHECK_DATA=1,
# the stored crawl health report.
HEALTHCHECK --interval=60s --timeout=20s --start-period=60s --retries=3 \
    CMD node dist/healthcheck.js || exit 1

ENTRYPOINT ["node", "dist/main.js"]
