# ── Stage: deps ───────────────────────────────────────────────────
FROM node:22-alpine AS deps

WORKDIR /app

RUN corepack enable

COPY package.json pnpm-workspace.yaml ./
COPY pnpm-lock.yaml* ./
COPY apps/worker/package.json ./apps/worker/
COPY packages/shared/package.json ./packages/shared/
COPY packages/smtp-resolver/package.json ./packages/smtp-resolver/
COPY packages/storage/package.json ./packages/storage/
COPY packages/egress-guard/package.json ./packages/egress-guard/
COPY packages/rls-connection/package.json ./packages/rls-connection/

RUN pnpm install --no-frozen-lockfile

# ── Stage: build ──────────────────────────────────────────────────
FROM deps AS build

COPY tsconfig.base.json ./
COPY packages/shared/src ./packages/shared/src
COPY packages/shared/tsconfig.json packages/shared/tsup.config.ts ./packages/shared/
COPY packages/smtp-resolver/ ./packages/smtp-resolver/
COPY packages/storage/ ./packages/storage/
COPY packages/egress-guard/ ./packages/egress-guard/
COPY packages/rls-connection/ ./packages/rls-connection/
COPY apps/worker/src ./apps/worker/src
COPY apps/worker/tsconfig.json apps/worker/tsup.config.ts ./apps/worker/

RUN pnpm --filter @bigbluebam/shared build \
 && pnpm --filter @bigbluebam/smtp-resolver build \
 && pnpm --filter @bigbluebam/storage build \
 && pnpm --filter @bigbluebam/egress-guard build \
 && pnpm --filter @bigbluebam/rls-connection build \
 && pnpm --filter @bigbluebam/worker build

RUN pnpm --filter @bigbluebam/worker deploy --prod /app/deployed


# ── Stage: dev ────────────────────────────────────────────────────
FROM deps AS dev

# ffmpeg/ffprobe for the bin-transcode job (media proxies + posters);
# postgresql18-client (pg_dump/pg_restore) for the database backup/restore jobs.
# The client MAJOR must be >= the managed Postgres server major: pg_dump refuses
# to dump a server newer than itself. Prod runs Postgres 18.x (Railway managed),
# so the client is pinned to 18; an 18 client also dumps the local 16 dev server.
# When the managed server moves to 19, bump this to postgresql19-client.
RUN apk add --no-cache ffmpeg postgresql18-client

COPY tsconfig.base.json ./
COPY packages/shared/ ./packages/shared/
COPY packages/smtp-resolver/ ./packages/smtp-resolver/
COPY packages/storage/ ./packages/storage/
COPY packages/egress-guard/ ./packages/egress-guard/
COPY packages/rls-connection/ ./packages/rls-connection/
COPY apps/worker/ ./apps/worker/

WORKDIR /app/apps/worker

CMD ["npx", "tsx", "watch", "src/worker.ts"]

# ── Stage: production ────────────────────────────────────────────
FROM node:22-alpine AS production

# tini+curl for PID1/healthcheck; ffmpeg/ffprobe for the bin-transcode job;
# postgresql18-client (pg_dump/pg_restore) for the database backup/restore jobs.
# The client MAJOR must be >= the managed Postgres server major (pg_dump refuses
# to dump a newer server). Prod is Postgres 18.x; bump to 19 when the server does.
RUN apk add --no-cache tini curl ffmpeg postgresql18-client

WORKDIR /app

RUN addgroup -g 1001 -S bbam \
 && adduser -S bbam -u 1001 -G bbam

COPY --from=build --chown=bbam:bbam /app/deployed/node_modules ./node_modules
COPY --from=build --chown=bbam:bbam /app/apps/worker/dist ./dist
COPY --from=build --chown=bbam:bbam /app/deployed/package.json ./

ARG GIT_COMMIT=unknown
ARG BUILD_DATE=unknown
ENV GIT_COMMIT=$GIT_COMMIT
ENV BUILD_DATE=$BUILD_DATE

# Ownership is set by COPY --chown above; a recursive chown would copy every
# node_modules file into a second layer (#198). Only /app itself needs it.
RUN chown bbam:bbam /app

USER bbam

ENTRYPOINT ["tini", "--"]
CMD ["node", "dist/worker.js"]
