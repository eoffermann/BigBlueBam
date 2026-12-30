import { z } from 'zod';
import { checkPlaceholderSecrets } from '@bigbluebam/shared';

/**
 * BBB_PERMISSIONS_ENFORCE schema, shared by loadEnv() and
 * readPermissionsEnforceMode() so both apply the same documented default.
 * Surrounding whitespace and case are ignored, and an empty string (what
 * docker-compose passes for an unset `${VAR:-}` reference) means "unset".
 */
const permissionsEnforceSchema = z.preprocess(
  (v) => {
    if (typeof v !== 'string') return v;
    const t = v.trim().toLowerCase();
    return t.length === 0 ? undefined : t;
  },
  z.enum(['off', 'warn', 'on']).default('warn'),
);

export type PermissionsEnforceMode = 'off' | 'warn' | 'on';

const optionalUrlSchema = z.preprocess(
  (v) => (typeof v === 'string' && v.trim().length === 0 ? undefined : v),
  z.string().url().optional(),
);

// Railway (and most managed PaaS providers) inject `PORT` and require the
// service to bind to it for healthchecks and the public proxy to work. Prefer
// PORT when set, fall back to the historical MCP_PORT (used by docker-compose),
// fall back to 3001 for local dev.
const envSchema = z.object({
  MCP_PORT: z.coerce
    .number()
    .int()
    .positive()
    .default(() => Number(process.env.PORT) || 3001),
  MCP_TRANSPORT: z.enum(['streamable-http', 'stdio', 'sse']).default('streamable-http'),
  API_INTERNAL_URL: z.string().url().default('http://localhost:3000'),
  HELPDESK_API_URL: z.string().url().default('http://localhost:4001'),
  BANTER_API_URL: z.string().url().default('http://localhost:4002'),
  BEACON_API_URL: z.string().url().default('http://beacon-api:4004/v1'),
  BRIEF_API_URL: z.string().url().default('http://brief-api:4005/v1'),
  BOLT_API_URL: z.string().url().default('http://bolt-api:4006/v1'),
  BEARING_API_URL: z.string().url().default('http://bearing-api:4007/v1'),
  BOARD_API_URL: z.string().url().default('http://board-api:4008/v1'),
  BOND_API_URL: z.string().url().default('http://bond-api:4009/v1'),
  BLAST_API_URL: z.string().url().default('http://blast-api:4010/v1'),
  BOOK_API_URL: z.string().url().default('http://book-api:4012/v1'),
  BENCH_API_URL: z.string().url().default('http://bench-api:4011/v1'),
  BILL_API_URL: z.string().url().default('http://bill-api:4014/v1'),
  BLANK_API_URL: z.string().url().default('http://blank-api:4013/v1'),
  BLUEPRINT_API_URL: z.string().url().default('http://blueprint-api:4015/v1'),
  BIN_API_URL: z.string().url().default('http://bin-api:4016/v1'),
  BAY_API_URL: z.string().url().default('http://bay-api:4017/v1'),
  BLIP_API_URL: z.string().url().default('http://blip-api:4018/v1'),
  BUREAU_API_URL: z.string().url().default('http://bureau-api:4015/v1'),
  REDIS_URL: z.string().url().default('redis://localhost:6379'),
  MCP_AUTH_REQUIRED: z.coerce.boolean().default(true),
  MCP_RATE_LIMIT_RPM: z.coerce.number().int().positive().default(120),
  // Wave D Phase 2: per-action permissions enforcement. Mirrors the api's
  // BBB_PERMISSIONS_ENFORCE setting. 'off' = no resolver call from MCP;
  // 'warn' = call resolver, record divergence, never block; 'on' = call
  // resolver, deny tool invocation on resolver-deny. The ALWAYS_PERMITTED
  // core tools (get_server_info, get_me, agent_heartbeat) bypass this in
  // all three modes — same shape as the §15 agent_policies gate.
  BBB_PERMISSIONS_ENFORCE: permissionsEnforceSchema,
  // Base URL of the api for POST /internal/permissions/dual-read. Optional:
  // when unset the resolver calls go to API_INTERNAL_URL, which every
  // deployment already sets for the tool calls themselves.
  BBB_API_INTERNAL_URL: optionalUrlSchema,
  // Wave 0.2: shared secret for the internal POST /tools/call HTTP route.
  // Must match INTERNAL_SERVICE_SECRET on the calling services (bolt-api,
  // worker, api). Absent, empty, or short means /tools/call returns 503.
  // Empty string is normalized to undefined because docker-compose
  // interpolation turns unset references into empty strings by default.
  INTERNAL_SERVICE_SECRET: z
    .preprocess((v) => (typeof v === 'string' && v.length === 0 ? undefined : v), z.string().min(32).optional()),
  // MCP_INTERNAL_API_TOKEN is no longer read. /tools/call acts with the
  // per-execution run credential the caller sends (see routes/tools-call.ts),
  // never with one shared service-account token; a leftover value is ignored.
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});

export type Env = z.infer<typeof envSchema>;

/**
 * Current per-action enforcement mode, read through the same schema as
 * loadEnv() (default 'warn'). Read per call so tests and a restarted
 * process see the live value. loadEnv() rejects an invalid value at
 * startup; should one appear later anyway, the documented default applies.
 */
export function readPermissionsEnforceMode(
  source: NodeJS.ProcessEnv = process.env,
): PermissionsEnforceMode {
  const parsed = permissionsEnforceSchema.safeParse(source.BBB_PERMISSIONS_ENFORCE);
  return parsed.success ? parsed.data : 'warn';
}

/**
 * Base URL for the api's internal permissions endpoint: BBB_API_INTERNAL_URL
 * when set, otherwise API_INTERNAL_URL (the same api the tools call), then
 * the docker-compose service name.
 */
export function readPermissionsApiUrl(source: NodeJS.ProcessEnv = process.env): string {
  const pick = (v: string | undefined) => (v && v.trim().length > 0 ? v.trim() : undefined);
  const url = pick(source.BBB_API_INTERNAL_URL) ?? pick(source.API_INTERNAL_URL) ?? 'http://api:4000';
  return url.replace(/\/$/, '');
}

export function loadEnv(): Env {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    console.error('Invalid environment variables:', result.error.flatten().fieldErrors);
    throw new Error('Invalid environment variables');
  }
  // Example secrets from .env.example or development defaults are public;
  // a production process refuses to start with one (warning elsewhere).
  const placeholderError = checkPlaceholderSecrets({
    service: 'mcp-server',
    values: { ...process.env, ...result.data },
    nodeEnv: process.env.NODE_ENV,
    refuse: ['INTERNAL_SERVICE_SECRET', 'INTERNAL_HELPDESK_SECRET'],
  });
  if (placeholderError) {
    console.error(placeholderError);
    throw new Error(placeholderError);
  }
  return result.data;
}
