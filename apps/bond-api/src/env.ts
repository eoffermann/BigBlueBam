import { z } from 'zod';
import { checkPlaceholderSecrets } from '@bigbluebam/shared';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(4009),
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
  // A deal's "Related" panel reads linked invoices and events from Bill's
  // and Book's own list routes, as the caller (lib/deal-related.ts).
  BILL_API_INTERNAL_URL: z.string().default('http://bill-api:4014'),
  BOOK_API_INTERNAL_URL: z.string().default('http://book-api:4012'),

  COOKIE_DOMAIN: z.string().optional(),
  COOKIE_SECURE: z.coerce.boolean().default(false),

  // Bolt integration (fire-and-forget event publishing)
  BOLT_API_INTERNAL_URL: z.string().default('http://bolt-api:4006'),
  INTERNAL_SERVICE_SECRET: z.string().min(32).optional(),

  // Public base URL for deep-linking into the Bond SPA from event payloads
  // (e.g. ${PUBLIC_URL}/bond/deals/:id). Matches book-api / bill-api convention.
  PUBLIC_URL: z.string().default('http://localhost'),

  // Wave D Phase 3: per-action permission enforcement. Mirrors the api's
  // BBB_PERMISSIONS_ENFORCE. 'warn' calls the resolver and records
  // divergence; 'on' additionally blocks on resolver-deny.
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
    service: 'bond-api',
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
