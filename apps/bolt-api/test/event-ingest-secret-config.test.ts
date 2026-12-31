import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// POST /v1/events/ingest is a service-to-service route. When
// INTERNAL_SERVICE_SECRET is not configured no caller can authenticate, so
// the route refuses every request with 503 and does nothing. With the
// secret configured it behaves as before: the right header gets through,
// a wrong or missing one gets 401.

const SECRET = 's'.repeat(32);

const { mockEnv } = vi.hoisted(() => ({
  mockEnv: {
    NODE_ENV: 'production',
    LOG_LEVEL: 'silent',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    INTERNAL_SERVICE_SECRET: undefined as string | undefined,
  },
}));
vi.mock('../src/env.js', () => ({ env: mockEnv }));

const { mockDb } = vi.hoisted(() => {
  function chain() {
    const c: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'orderBy', 'leftJoin', 'innerJoin', 'limit']) {
      c[m] = () => c;
    }
    c.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve([]).then(resolve, reject);
    return c;
  }
  return {
    mockDb: {
      select: vi.fn(() => chain()),
      insert: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      execute: vi.fn(),
    },
  };
});
vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));

const { queueAdd, detectCatalogDrift, dispatchToSubscribedRunners } = vi.hoisted(() => ({
  queueAdd: vi.fn(async () => ({ id: 'job-1' })),
  detectCatalogDrift: vi.fn(async () => undefined),
  dispatchToSubscribedRunners: vi.fn(async () => undefined),
}));
vi.mock('bullmq', () => ({
  Queue: class {
    add = queueAdd;
    async close() {}
  },
}));
vi.mock('../src/services/catalog-drift-detector.js', () => ({ detectCatalogDrift }));
vi.mock('../src/services/webhook-dispatch-hook.js', () => ({ dispatchToSubscribedRunners }));

const ORG = '00000000-0000-4000-8000-000000000001';

async function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('redis', {} as never);
  const { default: routes } = await import('../src/routes/event-ingestion.routes.js');
  await app.register(routes, { prefix: '/v1' });
  await app.ready();
  return app;
}

function ingest(app: Awaited<ReturnType<typeof buildApp>>, headers: Record<string, string>) {
  return app.inject({
    method: 'POST',
    url: '/v1/events/ingest',
    headers,
    payload: { event_type: 'task.created', source: 'bam', org_id: ORG, payload: {} },
  });
}

beforeEach(() => {
  mockDb.select.mockClear();
  queueAdd.mockClear();
  detectCatalogDrift.mockClear();
  dispatchToSubscribedRunners.mockClear();
});

describe('Bolt event ingest and the internal service secret', () => {
  it('refuses with 503 and does nothing when the secret is not configured', async () => {
    mockEnv.INTERNAL_SERVICE_SECRET = undefined;
    const app = await buildApp();
    for (const headers of [{}, { 'x-internal-secret': SECRET }]) {
      const res = await ingest(app, headers);
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('INTERNAL_AUTH_UNCONFIGURED');
    }
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
    expect(detectCatalogDrift).not.toHaveBeenCalled();
    expect(dispatchToSubscribedRunners).not.toHaveBeenCalled();
    await app.close();
  });

  it('accepts the configured secret and refuses a wrong or missing one', async () => {
    mockEnv.INTERNAL_SERVICE_SECRET = SECRET;
    const app = await buildApp();

    const ok = await ingest(app, { 'x-internal-secret': SECRET });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.matched).toBe(0);
    expect(detectCatalogDrift).toHaveBeenCalledTimes(1);

    const wrong = await ingest(app, { 'x-internal-secret': 't'.repeat(32) });
    expect(wrong.statusCode).toBe(401);
    const missing = await ingest(app, {});
    expect(missing.statusCode).toBe(401);
    expect(detectCatalogDrift).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('answers 401, not 500, for a header with the right character count but a different byte count', async () => {
    // Node decodes header bytes 0x80-0xFF as latin1, so one such byte is
    // one character in the string but two bytes once re-encoded as UTF-8.
    mockEnv.INTERNAL_SERVICE_SECRET = SECRET;
    const app = await buildApp();
    const res = await ingest(app, { 'x-internal-secret': 's'.repeat(31) + '\u00e9' });
    expect(res.statusCode).toBe(401);
    expect(detectCatalogDrift).not.toHaveBeenCalled();
    await app.close();
  });
});
