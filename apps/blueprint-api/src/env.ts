import { z } from 'zod';
import { checkPlaceholderSecrets } from '@bigbluebam/shared';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(4015),
  HOST: z.string().default('0.0.0.0'),

  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url().default('redis://localhost:6379'),

  SESSION_SECRET: z.string().min(32),
  CORS_ORIGIN: z.string().default('http://localhost:3000'),

  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),

  // Internal service URLs
  MCP_INTERNAL_URL: z.string().default('http://mcp-server:3001'),
  BBB_API_INTERNAL_URL: z.string().default('http://api:4000'),
  BOLT_API_INTERNAL_URL: z.string().default('http://bolt-api:4006'),
  INTERNAL_SERVICE_SECRET: z.string().min(32).optional(),

  COOKIE_DOMAIN: z.string().optional(),
  COOKIE_SECURE: z.coerce.boolean().default(false),

  // Public base URL for deep-link URLs in Bolt event payloads.
  PUBLIC_URL: z.string().default('http://localhost'),

  // Auto-layout: graphs above this node count run in the worker rather
  // than in-request. Keeps small graphs snappy and large ones off the
  // hot path.
  LAYOUT_INPROCESS_NODE_LIMIT: z.coerce.number().int().positive().default(200),

  // Per-action permission enforcement. Mirrors the api's flag.
  BBB_PERMISSIONS_ENFORCE: z.enum(['off', 'warn', 'on']).default('warn'),
});

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    const formatted = result.error.format();
    console.error('Invalid environment variables:', JSON.stringify(formatted, null, 2));
    process.exit(1);
  }
  // Example secrets from .env.example or development defaults are public;
  // a production process refuses to start with one (warning elsewhere).
  const placeholderError = checkPlaceholderSecrets({
    service: 'blueprint-api',
    values: result.data,
    nodeEnv: process.env.NODE_ENV,
    refuse: ['SESSION_SECRET', 'INTERNAL_SERVICE_SECRET'],
  });
  if (placeholderError) {
    console.error(placeholderError);
    process.exit(1);
  }
  return result.data;
}

export const env = loadEnv();
