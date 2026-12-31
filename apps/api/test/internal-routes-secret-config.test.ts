import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// The api's internal preflight (/internal/can-read,
// /internal/visibility/can-access) and the system-errors sink
// (/internal/system-errors/record) are service-to-service. When
// INTERNAL_SERVICE_SECRET is not configured no caller can authenticate, so
// they refuse with 503 and do nothing. With the secret configured they
// behave as before: the right header gets through, a wrong or missing one
// gets 401.

const SECRET = 's'.repeat(32);
const ORG = '11111111-1111-4111-8111-111111111111';
const USER = '33333333-3333-4333-8333-333333333333';
const TASK = '44444444-4444-4444-8444-444444444444';

const { mockEnv, askerCanActInOrg, askerIsOrgAdmin, preflightAccess, insertValues } = vi.hoisted(
  () => ({
    mockEnv: {
      NODE_ENV: 'production',
      LOG_LEVEL: 'silent',
      INTERNAL_SERVICE_SECRET: undefined as string | undefined,
    },
    askerCanActInOrg: vi.fn(async () => true),
    askerIsOrgAdmin: vi.fn(async () => false),
    preflightAccess: vi.fn(async () => ({ allowed: true, reason: 'ok', entity_org_id: ORG })),
    insertValues: vi.fn(async () => undefined),
  }),
);
vi.mock('../src/env.js', () => ({ env: mockEnv }));
vi.mock('../src/services/visibility.service.js', () => ({
  askerCanActInOrg,
  askerIsOrgAdmin,
  preflightAccess,
}));
vi.mock('../src/db/index.js', () => ({
  db: { insert: vi.fn(() => ({ values: insertValues })) },
  connection: { end: vi.fn() },
}));
vi.mock('../src/plugins/auth.js', () => ({ requireAuth: vi.fn(async () => undefined) }));

async function buildApp() {
  const app = Fastify({ logger: false });
  const { default: canRead } = await import('../src/routes/internal-can-read.routes.js');
  const { default: systemErrors } = await import('../src/routes/internal-system-errors.routes.js');
  await app.register(canRead);
  await app.register(systemErrors, { prefix: '/internal' });
  await app.ready();
  return app;
}

type App = Awaited<ReturnType<typeof buildApp>>;

const calls = {
  canRead: (app: App, headers: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: '/internal/can-read',
      headers,
      payload: { user_id: USER, org_id: ORG, target_url: `/b3/tasks/${TASK}` },
    }),
  canAccess: (app: App, headers: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: '/internal/visibility/can-access',
      headers,
      payload: { asker_user_id: USER, entity_type: 'org', entity_id: ORG },
    }),
  recordError: (app: App, headers: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: '/internal/system-errors/record',
      headers,
      payload: { service: 'bolt-api', message: 'boom' },
    }),
};

function nothingRan() {
  expect(preflightAccess).not.toHaveBeenCalled();
  expect(askerCanActInOrg).not.toHaveBeenCalled();
  expect(askerIsOrgAdmin).not.toHaveBeenCalled();
  expect(insertValues).not.toHaveBeenCalled();
}

beforeEach(() => {
  preflightAccess.mockClear();
  askerCanActInOrg.mockClear();
  askerIsOrgAdmin.mockClear();
  insertValues.mockClear();
});

describe('api internal routes and the internal service secret', () => {
  it.each(Object.keys(calls) as Array<keyof typeof calls>)(
    '%s refuses with 503 and does nothing when the secret is not configured',
    async (name) => {
      mockEnv.INTERNAL_SERVICE_SECRET = undefined;
      const app = await buildApp();
      for (const headers of [{}, { 'x-internal-secret': SECRET }]) {
        const res = await calls[name](app, headers);
        expect(res.statusCode).toBe(503);
        expect(res.json().error.code).toBe('INTERNAL_AUTH_UNCONFIGURED');
      }
      nothingRan();
      await app.close();
    },
  );

  it('accepts the configured secret and refuses a wrong or missing one', async () => {
    mockEnv.INTERNAL_SERVICE_SECRET = SECRET;
    const app = await buildApp();
    const good = { 'x-internal-secret': SECRET };

    const read = await calls.canRead(app, good);
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({ allowed: true });
    expect(preflightAccess).toHaveBeenCalledTimes(1);

    const access = await calls.canAccess(app, good);
    expect(access.statusCode).toBe(200);
    expect(askerCanActInOrg).toHaveBeenCalledTimes(1);

    const recorded = await calls.recordError(app, good);
    expect(recorded.statusCode).toBe(204);
    expect(insertValues).toHaveBeenCalledTimes(1);

    for (const call of Object.values(calls)) {
      expect((await call(app, { 'x-internal-secret': 't'.repeat(32) })).statusCode).toBe(401);
      expect((await call(app, {})).statusCode).toBe(401);
    }
    expect(preflightAccess).toHaveBeenCalledTimes(1);
    expect(askerCanActInOrg).toHaveBeenCalledTimes(1);
    expect(insertValues).toHaveBeenCalledTimes(1);
    await app.close();
  });
});
