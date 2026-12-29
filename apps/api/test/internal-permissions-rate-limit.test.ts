import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';

// Internal permission checks from a trusted service carry no Authorization
// header, so the global rate limiter would key them all on the service's
// container IP. Callers with a valid internal secret are exempt; anything
// else still counts against the route ceiling.

const SECRET = 's'.repeat(40);

vi.mock('../src/env.js', () => ({
  env: {
    INTERNAL_HELPDESK_SECRET: 'h'.repeat(40),
    INTERNAL_SERVICE_SECRET: 's'.repeat(40),
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
  },
}));

vi.mock('../src/db/index.js', () => {
  const select = () => {
    const chain: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'limit', 'innerJoin', 'leftJoin', 'orderBy']) {
      chain[m] = () => chain;
    }
    chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve([]).then(resolve, reject);
    return chain;
  };
  const insert = () => ({ values: () => Promise.resolve() });
  return { db: { select, insert }, connection: { end: vi.fn() } };
});

import internalPermissionsRoutes, {
  hasValidInternalSecret,
} from '../src/routes/internal-permissions.routes.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';

describe('POST /internal/permissions/dual-read rate limiting', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    // Same shape as the api: a global limiter keyed per client.
    await app.register(rateLimit, { max: 100, timeWindow: 60_000 });
    await app.register(internalPermissionsRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app?.close();
  });

  function post(headers: Record<string, string>) {
    return app.inject({
      method: 'POST',
      url: '/internal/permissions/dual-read',
      headers,
      payload: { user_id: USER_ID, permission_id: 'bam.task.create', scope: { org_id: null, project_id: null } },
    });
  }

  it('a caller with a valid internal secret is not counted against the rate limit', async () => {
    const res = await post({ 'x-internal-secret': SECRET });
    expect(res.statusCode).toBe(404); // reached the handler: no such user
    expect(res.headers['x-ratelimit-limit']).toBeUndefined();
    expect(res.headers['x-ratelimit-remaining']).toBeUndefined();
  });

  it('a caller with a wrong secret is still counted against the route ceiling', async () => {
    const res = await post({ 'x-internal-secret': 'w'.repeat(40) });
    expect(res.statusCode).toBe(401);
    expect(res.headers['x-ratelimit-limit']).toBe('10000');
  });

  it('a caller with no secret is still counted against the route ceiling', async () => {
    const res = await post({});
    expect(res.statusCode).toBe(401);
    expect(res.headers['x-ratelimit-limit']).toBe('10000');
  });

  it('hasValidInternalSecret accepts either configured secret and nothing else', () => {
    const req = (h: Record<string, string>) => ({ headers: h }) as never;
    expect(hasValidInternalSecret(req({ 'x-internal-secret': SECRET }))).toBe(true);
    expect(hasValidInternalSecret(req({ 'x-internal-token': 'h'.repeat(40) }))).toBe(true);
    expect(hasValidInternalSecret(req({ 'x-internal-secret': 'x' }))).toBe(false);
    expect(hasValidInternalSecret(req({}))).toBe(false);
  });
});
