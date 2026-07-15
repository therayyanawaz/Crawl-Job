# syntax=docker/dockerfile:1
FROM node:22-slim AS builder

WORKDIR /app

# Install build dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
RUN npm ci --ignore-scripts

# Copy source
COPY tsconfig.json ./
COPY src/ ./src/

# TypeScript compilation
RUN npx tsc

# ─── Runtime Stage ────────────────────────────────────────────────────────────
FROM node:22-slim AS runtime

WORKDIR /app

# Install Playwright and runtime dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
    libdbus-1-3 libxkbcommon0 libxcomposite1 libxdamage1 libxrandr2 \
    libgbm1 libpango-1.0-0 libcairo2 libasound2 libatspi2.0-0 \
    && rm -rf /var/lib/apt/lists/*

# Install Chromium for Playwright
RUN npx playwright install chromium --with-deps

# Copy built artifacts from builder
COPY --from=builder /app/dist/ ./dist/
COPY --from=builder /app/node_modules/ ./node_modules/
COPY package.json ./

# Default env
ENV NODE_ENV=production
ENV CRAWLEE_LOG_LEVEL=INFO

EXPOSE 8080

# Use the compiled output
ENTRYPOINT ["node", "dist/main.js"]
