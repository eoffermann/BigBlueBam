import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// Brief's /internal/* routes are service-to-service. When
// INTERNAL_SERVICE_SECRET is not configured no caller can authenticate, so
// the routes refuse with 503 and read nothing. With the secret configured
// they behave as before: the right header gets through, a wrong or missing
// one gets 401.

const SECRET = 's'.repeat(32);
const ORG = '41414141-4141-4414-8414-414141414141';
const USER = '43434343-4343-4434-8434-434343434343';
const DOC = '45454545-4545-4454-8454-454545454545';

const { mockEnv, select } = vi.hoisted(() => {
  function chain() {
    const obj: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'innerJoin', 'leftJoin', 'orderBy', 'limit']) obj[m] = () => obj;
    obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve([]).then(res, rej);
    return obj;
  }
  return {
    mockEnv: {
      NODE_ENV: 'production',
      LOG_LEVEL: 'silent',
      BBB_API_INTERNAL_URL: 'http://api:4000',
      BBB_PERMISSIONS_ENFORCE: 'on',
      INTERNAL_SERVICE_SECRET: undefined as string | undefined,
    },
    select: vi.fn(() => chain()),
  };
});
vi.mock('../src/env.js', () => ({ env: mockEnv }));
vi.mock('../src/db/index.js', () => ({ db: { select }, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/permissions.js', () => ({
  resolverConfig: () => ({ mode: 'on', apiInternalUrl: 'http://api:4000', internalSecret: 'x'.repeat(32) }),
}));

async function buildApp() {
  const app = Fastify({ logger: false });
  const { default: routes } = await import('../src/routes/internal.routes.js');
  await app.register(routes);
  await app.ready();
  return app;
}

function canRead(app: Awaited<ReturnType<typeof buildApp>>, headers: Record<string, string>) {
  return app.inject({
    method: 'POST',
    url: '/internal/can-read',
    headers,
    payload: { user_id: USER, org_id: ORG, target_url: `/brief/documents/${DOC}` },
  });
}

beforeEach(() => {
  select.mockClear();
});

describe('Brief internal routes and the internal service secret', () => {
  it('refuses with 503 and reads nothing when the secret is not configured', async () => {
    mockEnv.INTERNAL_SERVICE_SECRET = undefined;
    const app = await buildApp();
    for (const headers of [{}, { 'x-internal-service-secret': SECRET }]) {
      const res = await canRead(app, headers);
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('INTERNAL_AUTH_UNCONFIGURED');
    }
    expect(select).not.toHaveBeenCalled();
    await app.close();
  });

  it('accepts the configured secret and refuses a wrong or missing one', async () => {
    mockEnv.INTERNAL_SERVICE_SECRET = SECRET;
    const app = await buildApp();

    const ok = await canRead(app, { 'x-internal-service-secret': SECRET });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ allowed: false });
    expect(select).toHaveBeenCalled();
    const reads = select.mock.calls.length;

    const wrong = await canRead(app, { 'x-internal-service-secret': 't'.repeat(32) });
    expect(wrong.statusCode).toBe(401);
    const missing = await canRead(app, {});
    expect(missing.statusCode).toBe(401);
    expect(select.mock.calls.length).toBe(reads);
    await app.close();
  });
});
