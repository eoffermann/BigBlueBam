import 'dotenv/config';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import { env } from './env.js';
import { createErrorHandler, httpSystemErrorRecorder } from '@bigbluebam/logging';
import { healthCheckPlugin, registerGlobalRateLimit } from '@bigbluebam/service-health';
import { db, connection } from './db/index.js';
import redisPlugin from './plugins/redis.js';
import authPlugin from './plugins/auth.js';
import permissionsPlugin from './plugins/permissions.js';
import rlsPlugin from './plugins/rls.js';
import contractRoutes from './routes/contracts.routes.js';
import obligationRoutes from './routes/obligations.routes.js';
import deadlineRoutes from './routes/deadlines.routes.js';
import waiverRoutes from './routes/waivers.routes.js';
import vendorTierRoutes from './routes/vendor-tiers.routes.js';
import complianceRoutes from './routes/compliance.routes.js';
import settingsRoutes from './routes/settings.routes.js';
import internalRoutes, { stopBackgroundExtractions } from './routes/internal.routes.js';
import { SHUTDOWN_EXIT_MARGIN_MS, platformStopGrace, stopGraceNeededMs, stopGraceProblem } from '@bigbluebam/shared';
import websocketHandler from './ws/handler.js';
import { sql } from 'drizzle-orm';

const fastify = Fastify({
  logger: {
    level: env.LOG_LEVEL,
    transport:
      env.NODE_ENV === 'development'
        ? { target: 'pino-pretty', options: { colorize: true } }
        : undefined,
  },
  genReqId: () => crypto.randomUUID(),
});

fastify.setErrorHandler(
  createErrorHandler({
    serviceName: 'bulwark-api',
    recordError: env.INTERNAL_SERVICE_SECRET
      ? httpSystemErrorRecorder({
          url: `${env.BBB_API_INTERNAL_URL.replace(/\/+$/, '')}/internal/system-errors/record`,
          internalSecret: env.INTERNAL_SERVICE_SECRET,
        })
      : undefined,
  }),
);

fastify.setNotFoundHandler((request, reply) => {
  return reply.status(404).send({
    error: {
      code: 'NOT_FOUND',
      message: `Route ${request.method} ${request.url} not found`,
      details: [],
      request_id: request.id,
    },
  });
});

await fastify.register(cors, {
  origin: env.CORS_ORIGIN.split(','),
  credentials: true,
});

await fastify.register(cookie, { secret: env.SESSION_SECRET });

await registerGlobalRateLimit(fastify, {
  max: env.RATE_LIMIT_MAX,
  timeWindow: env.RATE_LIMIT_WINDOW_MS,
  nodeEnv: env.NODE_ENV,
});

fastify.addHook('onSend', async (_req, reply) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Cache-Control', 'no-store');
});

await fastify.register(redisPlugin);
await fastify.register(websocket, { options: { maxPayload: 1_048_576 } });
await fastify.register(authPlugin);
await fastify.register(rlsPlugin);
await fastify.register(permissionsPlugin);

// The /bulwark/ws realtime hub (refs-only, org-scoped rooms). Registered after the redis
// plugin so it can open its own subscriber connection (spec 5.2).
await fastify.register(websocketHandler);

// proposal.decided subscription (spec 2.2 / 5.4). TRANSPORT: Bolt is an ingest hub with no
// service fan-out, so delivery is via the internal route POST /internal/proposal-decided
// (guarded by INTERNAL_SERVICE_SECRET) that bolt-api will POST to. Nothing to "start" here
// beyond that route (registered in bulwarkRoutes in a later milestone); the handler is
// idempotent (CAS-guarded).

// Health + readiness (/health, /health/ready; there is no /readyz). Per spec 5.1/9.5, readiness
// checks ONLY Postgres + Redis so an
// llm-provider / bolt-api / Braid outage never cascades into bulwark "not ready."
await fastify.register(healthCheckPlugin, {
  service: 'bulwark-api',
  checks: {
    database: async () => {
      await db.execute(sql`SELECT 1`);
    },
    redis: async () => {
      await fastify.redis.ping();
    },
  },
});

// Bulwark REST surface (spec 5.1), split by resource group, all under /v1.
for (const routeGroup of [
  contractRoutes,
  obligationRoutes,
  deadlineRoutes,
  waiverRoutes,
  vendorTierRoutes,
  complianceRoutes,
  settingsRoutes,
  internalRoutes,
]) {
  await fastify.register(routeGroup, { prefix: '/v1' });
}

// Graceful shutdown. #463: background extractions are given up first, inside the platform's stop
// grace (shared stop-grace.ts: compose stop_grace_period as STOP_GRACE_SECONDS, Railway
// RAILWAY_DEPLOYMENT_DRAINING_SECONDS), never waited out: a chunk's AI call can take minutes and
// a run's candidates live only in memory, so finishing is not possible in the grace. Each run row
// is marked 'interrupted' and its claim expired, so the next re-drive tick restarts it and the
// abandoned-run streak never counts a deploy or restart. Without this every in-flight run was
// left 'running' and its successor counted it as a crash.
// #468: say at boot when the platform gives too little time to write those 'interrupted' rows (on
// Railway, RAILWAY_DEPLOYMENT_DRAINING_SECONDS unset means 0 s), so a missing setting shows up here
// and not later as contracts parked by deploys.
const BULWARK_INTERRUPT_MARK_MS = 10_000;
const bootGraceProblem = stopGraceProblem(
  platformStopGrace(process.env),
  stopGraceNeededMs(BULWARK_INTERRUPT_MARK_MS),
  'Marking in-flight background extractions interrupted',
);
if (bootGraceProblem) {
  fastify.log.warn(
    `${bootGraceProblem} Until then a deploy that lands during an extraction is counted against the contract as a crash (#463).`,
  );
}

let shuttingDown = false;
const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
for (const signal of signals) {
  process.on(signal, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const grace = platformStopGrace(process.env);
    const budgetMs = Math.max(1_000, grace.ms - SHUTDOWN_EXIT_MARGIN_MS);
    fastify.log.info(
      { budgetMs, graceSource: grace.source },
      `Received ${signal}: interrupting background extractions (at most ${Math.round(budgetMs / 1000)} s), then shutting down`,
    );
    try {
      const { interrupted, pending } = await stopBackgroundExtractions(budgetMs);
      fastify.log.info(
        { interrupted, pending },
        `bulwark: ${interrupted} background extraction(s) marked interrupted for the re-drive to restart${pending > 0 ? `; ${pending} could not be marked in time and are left for the stale-claim re-drive` : ''}`,
      );
      await fastify.close();
      await connection.end();
    } finally {
      process.exit(0);
    }
  });
}

try {
  await fastify.listen({ port: env.PORT, host: env.HOST });
  fastify.log.info(`Bulwark API listening on ${env.HOST}:${env.PORT}`);
  // Rebuild the per-org dispatch gate cache at boot (spec §6 / STJ3) so a Redis flush before
  // this instance came up cannot leave triggers dropped. Best-effort; the scheduled
  // gate-reconcile job is the ongoing backstop.
  void import('./services/gate.service.js')
    .then(({ rebuildAllGates }) => rebuildAllGates())
    .then((r) => fastify.log.info({ ...r }, 'bulwark gate rebuilt at boot'))
    .catch((err) => fastify.log.warn({ err }, 'bulwark boot gate rebuild failed (job will retry)'));
} catch (err) {
  fastify.log.error(err);
  process.exit(1);
}
