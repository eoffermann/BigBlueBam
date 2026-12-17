/**
 * Fastify options for blip-api that do not depend on env, kept here so tests
 * can assert them without loading the validated environment.
 */

/**
 * blip-api is only reached through nginx (/blip/api, /blip/ws, /blip/ingest),
 * which sets X-Forwarded-For. Without trustProxy every request's `ip` is the
 * nginx container, so the suite-wide per-IP limiter put every client in one
 * shared bucket. Same posture as apps/api (BAM-009).
 */
export const blipServerNetworkOptions = {
  trustProxy: true,
  // Telemetry batches can be large; the per-route ingest cap is enforced in the
  // handler from the resolved tracked-app config, but keep a generous ceiling.
  bodyLimit: 8 * 1024 * 1024,
} as const;

/**
 * The ingest route has its own per-key and per-app token buckets (Blip §11.1),
 * sized per tracked app. The suite-wide per-IP limiter (RATE_LIMIT_MAX per
 * window) is meant for the human REST surface and must not cap telemetry, where
 * many devices can share an address (carrier NAT, office networks).
 */
export const ingestRouteOptions = {
  config: { rateLimit: false },
} as const;
