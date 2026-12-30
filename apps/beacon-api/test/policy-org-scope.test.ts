// Beacon expiry policies stay inside the caller's org.
//
// - A Project policy can only be read, written or applied for a project in
//   the caller's org, and only by an org admin/owner, a SuperUser or an
//   admin of that project.
// - Organization policies need an org admin/owner (or a SuperUser).
// - An Organization save only reports the caller org's own project policies.
//
// The db mock emulates the tables: a select keeps a row only when every
// value in its WHERE clause appears among that row's values, so a lookup
// that forgets its org filter shows up as a cross-org row.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getTableName } from 'drizzle-orm';

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const PROJECT_A = '00000000-0000-4000-8000-0000000003a1';
const PROJECT_B = '00000000-0000-4000-8000-0000000003b1';
const MEMBER_B = '00000000-0000-4000-8000-0000000000b1';
const PROJECT_ADMIN_B = '00000000-0000-4000-8000-0000000000b2';
const ADMIN_B = '00000000-0000-4000-8000-0000000000b3';

const h = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    select: h.mockSelect,
    insert: h.mockInsert,
    update: h.mockUpdate,
    delete: vi.fn(),
    transaction: vi.fn(),
    execute: vi.fn(async () => ({ rows: [] })),
  },
  connection: { end: vi.fn() },
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    QDRANT_URL: 'http://qdrant:6333',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    COOKIE_SECURE: false,
  },
}));

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: { headers: Record<string, string>; user?: unknown }) => {
    request.user = JSON.parse(request.headers['x-test-user']!);
  },
  requireScope: () => async () => undefined,
}));

vi.mock('../src/middleware/dual-read.js', () => ({
  shadowOnly: () => async () => undefined,
}));

let TABLES: Record<string, Array<Record<string, unknown>>> = {};

const dialect = new PgDialect();
function params(cond: unknown): unknown[] {
  if (!cond) return [];
  try {
    return dialect.sqlToQuery(cond as never).params;
  } catch {
    return [];
  }
}

function emulatedChain() {
  const obj: Record<string, unknown> = {};
  let table = '';
  let where: unknown;
  const rows = () => {
    const p = params(where);
    return (TABLES[table] ?? []).filter((r) => {
      const values = Object.values(r);
      return p.every((v) => values.includes(v));
    });
  };
  obj.from = vi.fn((t: unknown) => {
    try {
      table = getTableName(t as never);
    } catch {
      table = '';
    }
    return obj;
  });
  for (const m of ['innerJoin', 'leftJoin', 'orderBy', 'groupBy', 'offset', 'limit']) obj[m] = vi.fn(() => obj);
  obj.where = vi.fn((c: unknown) => {
    where = c;
    return obj;
  });
  obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve(rows()).then(res, rej);
  return obj;
}

function writeChain() {
  const obj: Record<string, unknown> = {};
  for (const m of ['values', 'set', 'where', 'onConflictDoUpdate', 'onConflictDoNothing']) obj[m] = vi.fn(() => obj);
  obj.returning = vi.fn(async () => [{ id: 'policy-row' }]);
  obj.then = (res: (v: unknown) => unknown) => Promise.resolve([]).then(res);
  return obj;
}

const WIDE = { min_expiry_days: 7, max_expiry_days: 365, default_expiry_days: 90, grace_period_days: 14 };
const NARROW = { min_expiry_days: 7, max_expiry_days: 7, default_expiry_days: 7, grace_period_days: 1 };

function baseTables() {
  return {
    projects: [
      { id: PROJECT_A, org_id: ORG_A },
      { id: PROJECT_B, org_id: ORG_B },
    ],
    project_memberships: [
      { id: 'pm1', project_id: PROJECT_B, user_id: MEMBER_B, role: 'member' },
      { id: 'pm2', project_id: PROJECT_B, user_id: PROJECT_ADMIN_B, role: 'admin' },
    ],
    beacon_expiry_policies: [
      {
        id: 'pa',
        scope: 'Project',
        organization_id: ORG_A,
        project_id: PROJECT_A,
        min_expiry_days: 1,
        max_expiry_days: 1000,
        default_expiry_days: 30,
        grace_period_days: 7,
      },
    ] as Array<Record<string, unknown>>,
  };
}

function user(id: string, role: string) {
  return JSON.stringify({ id, org_id: ORG_B, role, is_superuser: false });
}

async function buildApp() {
  const { default: policyRoutes } = await import('../src/routes/policy.routes.js');
  const app = Fastify();
  app.decorate('requireCan', () => async () => undefined);
  app.setErrorHandler((err: { statusCode?: number; code?: string; message: string }, _req, reply) => {
    reply.status(err.statusCode ?? 500).send({ error: { code: err.code, message: err.message } });
  });
  await app.register(policyRoutes);
  await app.ready();
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  TABLES = baseTables();
  h.mockSelect.mockImplementation(() => emulatedChain());
  h.mockInsert.mockImplementation(() => writeChain());
  h.mockUpdate.mockImplementation(() => writeChain());
});

describe('policy service keeps Project policies inside the caller org', () => {
  it('refuses a Project policy for a project owned by another org', async () => {
    const { setPolicy } = await import('../src/services/policy.service.js');
    await expect(setPolicy('Project', ORG_B, PROJECT_A, NARROW, ADMIN_B)).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(h.mockInsert).not.toHaveBeenCalled();
    expect(h.mockUpdate).not.toHaveBeenCalled();
  });

  it('refuses a Project policy with no project_id', async () => {
    const { setPolicy } = await import('../src/services/policy.service.js');
    await expect(setPolicy('Project', ORG_B, undefined, NARROW, ADMIN_B)).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(h.mockUpdate).not.toHaveBeenCalled();
  });

  it('saves a Project policy for a project in the caller org', async () => {
    const { setPolicy } = await import('../src/services/policy.service.js');
    await setPolicy('Project', ORG_B, PROJECT_B, NARROW, ADMIN_B);
    expect(h.mockInsert).toHaveBeenCalled();
    const values = (h.mockInsert.mock.results[0]!.value as { values: ReturnType<typeof vi.fn> })
      .values.mock.calls[0]![0];
    expect(values).toMatchObject({ scope: 'Project', organization_id: ORG_B, project_id: PROJECT_B });
  });

  it("does not name another org's project ids in Organization-scope warnings", async () => {
    const { setPolicy } = await import('../src/services/policy.service.js');
    const result = await setPolicy('Organization', ORG_B, undefined, WIDE, ADMIN_B);
    expect(JSON.stringify(result.warnings)).not.toContain(PROJECT_A);
  });

  it("still warns about the caller org's own out-of-range project policies", async () => {
    TABLES.beacon_expiry_policies.push({
      id: 'pb',
      scope: 'Project',
      organization_id: ORG_B,
      project_id: PROJECT_B,
      min_expiry_days: 1,
      max_expiry_days: 1000,
      default_expiry_days: 30,
      grace_period_days: 7,
    });
    const { setPolicy } = await import('../src/services/policy.service.js');
    const result = await setPolicy('Organization', ORG_B, undefined, WIDE, ADMIN_B);
    expect(JSON.stringify(result.warnings)).toContain(PROJECT_B);
  });

  it('ignores a Project policy row stored under another org when resolving', async () => {
    TABLES.beacon_expiry_policies.push({
      id: 'foreign',
      scope: 'Project',
      organization_id: ORG_A,
      project_id: PROJECT_B,
      min_expiry_days: 7,
      max_expiry_days: 7,
      default_expiry_days: 7,
      grace_period_days: 1,
    });
    const { resolveExpiryPolicy } = await import('../src/services/policy.service.js');
    const policy = await resolveExpiryPolicy(PROJECT_B, ORG_B);
    expect(policy.max_days).toBe(365);
  });
});

describe('PUT /policies role checks', () => {
  it('refuses an Organization policy from a plain member', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/policies',
      headers: { 'x-test-user': user(MEMBER_B, 'member') },
      payload: { scope: 'Organization', ...WIDE },
    });
    expect(res.statusCode).toBe(403);
    expect(h.mockInsert).not.toHaveBeenCalled();
  });

  it('accepts an Organization policy from an org admin', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/policies',
      headers: { 'x-test-user': user(ADMIN_B, 'admin') },
      payload: { scope: 'Organization', ...WIDE },
    });
    expect(res.statusCode).toBe(200);
  });

  it('refuses a Project policy from a plain project member', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/policies',
      headers: { 'x-test-user': user(MEMBER_B, 'member') },
      payload: { scope: 'Project', project_id: PROJECT_B, ...WIDE },
    });
    expect(res.statusCode).toBe(403);
    expect(h.mockInsert).not.toHaveBeenCalled();
  });

  it('accepts a Project policy from an admin of that project', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/policies',
      headers: { 'x-test-user': user(PROJECT_ADMIN_B, 'member') },
      payload: { scope: 'Project', project_id: PROJECT_B, ...WIDE },
    });
    expect(res.statusCode).toBe(200);
  });

  it("answers 404 to an org admin naming another org's project", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/policies',
      headers: { 'x-test-user': user(ADMIN_B, 'owner') },
      payload: { scope: 'Project', project_id: PROJECT_A, ...NARROW },
    });
    expect(res.statusCode).toBe(404);
    expect(h.mockInsert).not.toHaveBeenCalled();
    expect(h.mockUpdate).not.toHaveBeenCalled();
  });
});
