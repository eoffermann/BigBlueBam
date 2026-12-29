import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// The SuperUser organization views (/v1/platform/orgs list, get, create and
// update, and /superuser/organizations/:id) return org settings with every
// secret replaced by a `<key>_set` boolean. A settings update that sends the
// redacted copy back keeps the stored secrets, and the audit row never
// records a secret value.

const ORG = '11111111-1111-4111-8111-111111111111';
const RELAY_PASSWORD = 'platform-view-relay-pass-90d1';
const API_TOKEN = 'tok-5e1b-integration';

const { fakeDb, results, setCalls, insertCalls, logSuperuserActionSvc } = vi.hoisted(() => {
  // A chainable stand-in for drizzle: every builder method returns the same
  // chain, and awaiting it yields the next queued result.
  const results: unknown[][] = [];
  const setCalls: unknown[] = [];
  const insertCalls: unknown[] = [];
  const makeChain = (): unknown => {
    const chain: Record<string, unknown> = {};
    const self = new Proxy(chain, {
      get(_t, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
            Promise.resolve(results.length > 0 ? results.shift() : []).then(resolve, reject);
        }
        if (prop === 'set') {
          return (arg: unknown) => {
            setCalls.push(arg);
            return self;
          };
        }
        if (prop === 'values') {
          return (arg: unknown) => {
            insertCalls.push(arg);
            return self;
          };
        }
        return () => self;
      },
    });
    return self;
  };
  const fakeDb = {
    select: () => makeChain(),
    insert: () => makeChain(),
    update: () => makeChain(),
    delete: () => makeChain(),
    execute: async () => [],
    transaction: async (fn: (tx: unknown) => unknown) => fn(fakeDb),
  };
  return { fakeDb, results, setCalls, insertCalls, logSuperuserActionSvc: vi.fn() };
});

vi.mock('../src/env.js', () => ({
  env: {
    SESSION_TTL_SECONDS: 604800,
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    NODE_ENV: 'test',
    SESSION_SECRET: 'a'.repeat(32),
    REDIS_URL: 'redis://localhost:6379',
    LOG_LEVEL: 'silent',
    COOKIE_SECURE: false,
  },
}));
vi.mock('../src/db/index.js', () => ({ db: fakeDb, connection: { end: vi.fn() } }));
vi.mock('../src/services/session.service.js', () => ({
  setActiveOrgId: vi.fn(),
  clearActiveOrgId: vi.fn(),
}));
vi.mock('../src/services/superuser-audit.service.js', () => ({ logSuperuserAction: logSuperuserActionSvc }));
vi.mock('../src/services/permissions.service.js', () => ({ invalidatePermissionsForUser: vi.fn() }));
vi.mock('../src/services/priorities.service.js', () => ({ seedDefaultPriorities: vi.fn() }));
vi.mock('../src/services/role-resolver.js', () => ({
  resolveOrgUserRoles: vi.fn(),
  resolveUserOrgRole: vi.fn(),
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
}));

import platformRoutes from '../src/routes/platform.routes.js';
import superuserRoutes from '../src/routes/superuser.routes.js';

function settings(): Record<string, unknown> {
  return {
    permissions: { members_can_invite_members: true },
    smtp: { host: 'smtp.relay.example', port: 587, user: 'u', password: RELAY_PASSWORD, from: 'a@b.example' },
    crm: { api_token: API_TOKEN, region: 'eu' },
  };
}

function orgRow(s: Record<string, unknown> = settings()) {
  return {
    id: ORG,
    name: 'Island Org',
    slug: 'island-org',
    plan: 'free',
    logo_url: null,
    settings: s,
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-02T00:00:00Z'),
    deleted_at: null,
    deleted_by: null,
  };
}

function expectNoSecrets(body: string) {
  expect(body).not.toContain(RELAY_PASSWORD);
  expect(body).not.toContain(API_TOKEN);
}

describe('SuperUser organization views never return a settings secret', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.decorateRequest('sessionId', null);
    app.decorateRequest('isImpersonating', false);
    app.decorateRequest('impersonator', null);
    app.addHook('preHandler', async (req) => {
      const r = req as unknown as Record<string, unknown>;
      r.user = { id: 'su-1', is_superuser: true, org_id: ORG, active_org_id: ORG };
      r.sessionId = 'sess-su';
    });
    await app.register(platformRoutes);
    await app.register(superuserRoutes, { prefix: '/superuser' });
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    results.length = 0;
    setCalls.length = 0;
    insertCalls.length = 0;
    logSuperuserActionSvc.mockClear();
  });

  it('GET /v1/platform/orgs/:id', async () => {
    results.push([orgRow()], [{ count: 3 }]);
    const res = await app.inject({ method: 'GET', url: `/v1/platform/orgs/${ORG}` });
    expect(res.statusCode).toBe(200);
    expectNoSecrets(res.body);
    const data = res.json().data;
    expect(data.settings.smtp.password_set).toBe(true);
    expect(data.settings.smtp).not.toHaveProperty('password');
    expect(data.settings.crm).toEqual({ api_token_set: true, region: 'eu' });
    expect(data.member_count).toBe(3);
  });

  it('GET /v1/platform/orgs', async () => {
    results.push([{ org: orgRow(), member_count: 2 }]);
    const res = await app.inject({ method: 'GET', url: '/v1/platform/orgs' });
    expect(res.statusCode).toBe(200);
    expectNoSecrets(res.body);
    expect(res.json().data[0].settings.smtp.password_set).toBe(true);
    expect(res.json().data[0].member_count).toBe(2);
  });

  it('POST /v1/platform/orgs', async () => {
    results.push([orgRow({ smtp: { host: 'h', password: RELAY_PASSWORD } })]);
    const res = await app.inject({ method: 'POST', url: '/v1/platform/orgs', payload: { name: 'Island Org' } });
    expect(res.statusCode).toBe(201);
    expectNoSecrets(res.body);
  });

  it('PATCH /v1/platform/orgs/:id keeps stored secrets, answers redacted, audits redacted', async () => {
    // 1: the stored settings, 2: the updated row.
    const incoming = {
      permissions: { members_can_invite_members: false },
      smtp: { host: 'smtp.relay.example', port: 587, user: 'u', password_set: true, from: 'a@b.example' },
      crm: { api_token_set: true, region: 'us' },
    };
    const merged = {
      permissions: { members_can_invite_members: false },
      smtp: { host: 'smtp.relay.example', port: 587, user: 'u', from: 'a@b.example', password: RELAY_PASSWORD },
      crm: { region: 'us', api_token: API_TOKEN },
    };
    results.push([{ settings: settings() }], [orgRow(merged)]);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/platform/orgs/${ORG}`,
      payload: { settings: incoming },
    });
    expect(res.statusCode).toBe(200);
    expectNoSecrets(res.body);
    expect(res.json().data.settings.crm).toEqual({ region: 'us', api_token_set: true });

    const written = setCalls[0] as { settings: Record<string, any> };
    expect(written.settings).toEqual(merged);

    // The audit insert (the route's own logSuperuserAction) carries no secret.
    expect(JSON.stringify(insertCalls)).not.toContain(RELAY_PASSWORD);
  });

  it('PATCH /v1/platform/orgs/:id audit row never records a new secret value', async () => {
    results.push([{ settings: settings() }], [orgRow()]);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/platform/orgs/${ORG}`,
      payload: { settings: { smtp: { host: 'h', password: 'brand-new-relay-pass' } } },
    });
    expect(res.statusCode).toBe(200);
    expect((setCalls[0] as { settings: Record<string, any> }).settings.smtp.password).toBe('brand-new-relay-pass');
    expect(JSON.stringify(insertCalls)).not.toContain('brand-new-relay-pass');
    expect(res.body).not.toContain('brand-new-relay-pass');
  });

  it('GET /superuser/organizations/:id', async () => {
    // org row, owners, projects, role counts, recent activity.
    results.push([orgRow()], [], [], [], []);
    const res = await app.inject({ method: 'GET', url: `/superuser/organizations/${ORG}` });
    expect(res.statusCode).toBe(200);
    expectNoSecrets(res.body);
    expect(res.json().settings.smtp.password_set).toBe(true);
    expect(res.json().settings.crm.api_token_set).toBe(true);
  });
});
