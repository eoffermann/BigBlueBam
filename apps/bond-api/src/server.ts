import 'dotenv/config';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { createHash } from 'node:crypto';
import { SESSION_EXPIRES_HEADER, rateLimitKeyFor } from '@bigbluebam/shared';
import websocket from '@fastify/websocket';
import { env } from './env.js';
import { createErrorHandler, httpSystemErrorRecorder } from '@bigbluebam/logging';
import { healthCheckPlugin } from '@bigbluebam/service-health';
import { db, connection } from './db/index.js';
import redisPlugin from './plugins/redis.js';
import authPlugin from './plugins/auth.js';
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

// Error handler
// Wire 5xxs into the platform-wide system_errors table via the api's
// internal endpoint so they show up in the SuperUser Log Analysis tab.
fastify.setErrorHandler(
  createErrorHandler({
    serviceName: 'bond-api',
    recordError: env.INTERNAL_SERVICE_SECRET
      ? httpSystemErrorRecorder({
          url: `${env.BBB_API_INTERNAL_URL.replace(/\/+$/, '')}/internal/system-errors/record`,
          internalSecret: env.INTERNAL_SERVICE_SECRET,
        })
      : undefined,
  }),
);

// Not found handler — standard error envelope for unknown routes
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

// Plugins
await fastify.register(cors, {
  exposedHeaders: [SESSION_EXPIRES_HEADER],
  origin: env.CORS_ORIGIN.split(','),
  credentials: true,
});

await fastify.register(cookie, {
  secret: env.SESSION_SECRET,
});

await fastify.register(rateLimit, {
  // Device-token requests are counted per token, not per (Cloudflare edge) IP.
  keyGenerator: (req) =>
    rateLimitKeyFor(req.headers.authorization, req.ip, (v) =>
      createHash('sha256').update(v).digest('hex'),
    ),
  max: env.RATE_LIMIT_MAX,
  timeWindow: env.RATE_LIMIT_WINDOW_MS,
});

// Security headers
fastify.addHook('onSend', async (_req, reply) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Cache-Control', 'no-store');
});

// Redis plugin
await fastify.register(redisPlugin);

// Auth plugin
await fastify.register(authPlugin);

// Per-action permissions plugin (Wave D Phase 3)
import permissionsPlugin from './plugins/permissions.js';
await fastify.register(permissionsPlugin);

// WebSocket support for the realtime pipeline hub (T1 live deal updates).
await fastify.register(websocket, {
  options: { maxPayload: 4096 },
});

// Health + readiness probes (shared plugin)
await fastify.register(healthCheckPlugin, {
  service: 'bond-api',
  checks: {
    database: async () => { await db.execute(sql`SELECT 1`); },
    redis: async () => { await fastify.redis.ping(); },
  },
});

// Routes
import contactRoutes from './routes/contacts.routes.js';
import companyRoutes from './routes/companies.routes.js';
import pipelineRoutes from './routes/pipelines.routes.js';
import dealRoutes from './routes/deals.routes.js';
import activityRoutes from './routes/activities.routes.js';
import scoringRoutes from './routes/scoring.routes.js';
import analyticsRoutes from './routes/analytics.routes.js';
import customFieldRoutes from './routes/custom-fields.routes.js';
import importRoutes from './routes/imports.routes.js';
// §7 Wave 5 dedupe
import dedupeRoutes from './routes/dedupe.routes.js';
import userSettingsRoutes from './routes/user-settings.routes.js';
// Internal cross-app routes (INTERNAL_SERVICE_SECRET-guarded; e.g. book-api
// auto-creating a contact on a public booking).
import internalRoutes from './routes/internal.routes.js';
// Realtime pipeline WebSocket — nginx exposes this at /bond/ws (no /v1
// prefix; the proxy targets /ws directly), mirroring blueprint/ws.
import wsRoutes from './routes/ws.routes.js';

await fastify.register(contactRoutes, { prefix: '/v1' });
await fastify.register(companyRoutes, { prefix: '/v1' });
await fastify.register(pipelineRoutes, { prefix: '/v1' });
await fastify.register(dealRoutes, { prefix: '/v1' });
await fastify.register(activityRoutes, { prefix: '/v1' });
await fastify.register(scoringRoutes, { prefix: '/v1' });
await fastify.register(analyticsRoutes, { prefix: '/v1' });
await fastify.register(customFieldRoutes, { prefix: '/v1' });
await fastify.register(importRoutes, { prefix: '/v1' });
// §7 Wave 5 dedupe
await fastify.register(dedupeRoutes, { prefix: '/v1' });
await fastify.register(userSettingsRoutes, { prefix: '/v1' });
await fastify.register(internalRoutes, { prefix: '/v1' });
await fastify.register(wsRoutes);

// Graceful shutdown
const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
for (const signal of signals) {
  process.on(signal, async () => {
    fastify.log.info(`Received ${signal}, shutting down gracefully...`);
    await fastify.close();
    await connection.end();
    process.exit(0);
  });
}

// Start server
try {
  await fastify.listen({ port: env.PORT, host: env.HOST });
  fastify.log.info(`Bond API listening on ${env.HOST}:${env.PORT}`);
} catch (err) {
  fastify.log.error(err);
  process.exit(1);
}
