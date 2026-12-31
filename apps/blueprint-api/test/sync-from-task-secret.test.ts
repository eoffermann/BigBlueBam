// POST /internal/sync-from-task is called by the Bam api with the shared
// INTERNAL_SERVICE_SECRET. The secret is compared in constant time (no
// early exit on the first differing byte, no length leak), the right one
// is accepted, and a wrong, missing or unconfigured one gets 401 with no
// node touched.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

const SECRET = 's'.repeat(40);
const ORG = '00000000-0000-4000-8000-00000000000a';
const TASK = '00000000-0000-4000-8000-0000000004a1';

const { mockEnv, applyTaskSyncToNodes, timingSafeEqualSpy } = vi.hoisted(() => ({
  mockEnv: {
    NODE_ENV: 'production',
    LOG_LEVEL: 'silent',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    INTERNAL_SERVICE_SECRET: 's'.repeat(40) as string | undefined,
  },
  applyTaskSyncToNodes: vi.fn(async () => ({ affected_diagrams: [] as string[] })),
  timingSafeEqualSpy: { fn: null as null | ((...a: unknown[]) => unknown) },
}));

vi.mock('node:crypto', async (orig) => {
  const actual = await orig<typeof import('node:crypto')>();
  const spy = vi.fn(actual.timingSafeEqual);
  timingSafeEqualSpy.fn = spy;
  return { ...actual, default: { ...actual, timingSafeEqual: spy }, timingSafeEqual: spy };
});
vi.mock('../src/env.js', () => ({ env: mockEnv }));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => undefined,
  requireScope: () => async () => undefined,
}));
vi.mock('@bigbluebam/shared', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  publishBoltEvent: vi.fn(async () => {}),
}));
vi.mock('../src/lib/broadcast.js', () => ({ broadcastToDiagram: vi.fn(async () => {}) }));
vi.mock('../src/services/diagram.service.js', () => ({}));
vi.mock('../src/services/cross-product.service.js', () => ({ applyTaskSyncToNodes }));

async function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('redis', {} as never);
  const { default: crossRoutes } = await import('../src/routes/cross-product.routes.js');
  await app.register(crossRoutes);
  await app.ready();
  return app;
}

function sync(app: Awaited<ReturnType<typeof buildApp>>, headers: Record<string, string>) {
  return app.inject({
    method: 'POST',
    url: '/internal/sync-from-task',
    headers,
    payload: { task_id: TASK, org_id: ORG, title: 'new title' },
  });
}

beforeEach(() => {
  applyTaskSyncToNodes.mockClear();
  (timingSafeEqualSpy.fn as ReturnType<typeof vi.fn> | null)?.mockClear();
  mockEnv.INTERNAL_SERVICE_SECRET = SECRET;
});

describe('Blueprint sync-from-task and the internal service secret', () => {
  it('accepts the configured secret, compared in constant time', async () => {
    const app = await buildApp();
    const res = await sync(app, { 'x-internal-secret': SECRET });
    expect(res.statusCode).toBe(200);
    expect(applyTaskSyncToNodes).toHaveBeenCalledTimes(1);
    expect(timingSafeEqualSpy.fn).toHaveBeenCalled();
    await app.close();
  });

  it('refuses a wrong secret of the same length after a constant-time compare', async () => {
    const app = await buildApp();
    const res = await sync(app, { 'x-internal-secret': 't'.repeat(40) });
    expect(res.statusCode).toBe(401);
    expect(timingSafeEqualSpy.fn).toHaveBeenCalled();
    expect(applyTaskSyncToNodes).not.toHaveBeenCalled();
    await app.close();
  });

  it('refuses a wrong length, a missing header and an unconfigured secret', async () => {
    const app = await buildApp();
    expect((await sync(app, { 'x-internal-secret': 'short' })).statusCode).toBe(401);
    expect((await sync(app, {})).statusCode).toBe(401);
    mockEnv.INTERNAL_SERVICE_SECRET = undefined;
    expect((await sync(app, { 'x-internal-secret': SECRET })).statusCode).toBe(401);
    expect(applyTaskSyncToNodes).not.toHaveBeenCalled();
    await app.close();
  });
});
