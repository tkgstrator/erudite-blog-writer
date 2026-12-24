# syntax=docker/dockerfile:1

# ---- web-build: Vite production build of the admin Web UI (dist/web) ----------
FROM oven/bun:1-alpine AS web-build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY tsconfig.json ./
COPY web ./web
RUN bun run build:web

# ---- deps: production dependencies only -------------------------------------
FROM oven/bun:1-alpine AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

# ---- runtime ------------------------------------------------------------------
FROM oven/bun:1-alpine AS runtime
ARG APP_VERSION=dev
ARG GIT_SHA=unknown

LABEL org.opencontainers.image.title="blogwriter" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${GIT_SHA}"

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data \
    APP_VERSION=${APP_VERSION} \
    GIT_SHA=${GIT_SHA}

WORKDIR /app

# /data holds the SQLite database (WAL files included); it must be writable by the non-root user.
RUN mkdir -p /data && chown bun:bun /data

COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --from=web-build --chown=bun:bun /app/dist/web ./dist/web
COPY --chown=bun:bun package.json tsconfig.json ./
COPY --chown=bun:bun src ./src

USER bun

VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:3000/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

# `bun` as PID 1 receives SIGTERM directly; compose also sets `init: true`.
CMD ["bun", "run", "src/index.ts"]
