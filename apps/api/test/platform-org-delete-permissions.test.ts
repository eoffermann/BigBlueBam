import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// Deleting an org must take each member's role in that org with it: the
// org-scope group rows go in the same transaction as the memberships, and
// each affected user's cached permission context is cleared afterwards.

const ORG_ID = '22222222-2222-4222-8222-222222222222';
const ADMIN_USER = '11111111-1111-4111-8111-111111111111';
const MEMBER_USER = '33333333-3333-4333-8333-333333333333';
const GROUP_ONLY_USER = '44444444-4444-4444-8444-444444444444';

const { calls, selectQueue, invalidate } = vi.hoisted(() => ({
  calls: { deletes: [] as string[], committed: false },
  selectQueue: [] as unknown[][],
  invalidate: vi.fn(async (_userId: string, _orgId?: string) => {}),
}));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: 'postgres://x:y@localhost:5432/z' },
}));

vi.mock('../src/db/index.js', async () => {
  const { getTableName } = await import('drizzle-orm');
  const chainOf = (rows: unknown[]) => {
    const chain: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'limit', 'innerJoin', 'leftJoin', 'orderBy', 'set', 'values']) {
      chain[m] = () => chain;
    }
    chain.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(res, rej);
    return chain;
  };
  const db: Record<string, unknown> = {
    select: () => chainOf(selectQueue.shift() ?? []),
    update: () => chainOf([]),
    insert: () => chainOf([]),
    execute: async () => [],
    delete: (table: unknown) => {
      calls.deletes.push(getTableName(table as never));
      return chainOf([]);
    },
  };
  db.transaction = async (fn: (tx: unknown) => unknown) => {
    const out = await fn(db);
    calls.committed = true;
    return out;
  };
  return { db, connection: { end: vi.fn() } };
});

vi.mock('../src/services/permissions.service.js', () => ({
  invalidatePermissionsForUser: (userId: string, orgId?: string) => {
    // Must run only after the transaction has committed.
    expect(calls.committed).toBe(true);
    return invalidate(userId, orgId);
  },
}));
vi.mock('../src/services/session.service.js', () => ({ setActiveOrgId: vi.fn(), clearActiveOrgId: vi.fn() }));
vi.mock('../src/services/priorities.service.js', () => ({ seedDefaultPriorities: vi.fn() }));
vi.mock('../src/services/role-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/role-resolver.js')>()),
  resolveOrgUserRoles: vi.fn(),
  resolveUserOrgRole: vi.fn(),
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
}));

import platformRoutes from '../src/routes/platform.routes.js';

describe('DELETE /v1/platform/orgs/:id', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    calls.deletes = [];
    calls.committed = false;
    selectQueue.length = 0;
    invalidate.mockClear();
    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = { id: 'su-1', is_superuser: true };
    });
    app.decorate('requireCan', () => async () => {});
    await app.register(platformRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app?.close();
  });

  it('removes the org-scope role rows and clears each affected member cache after commit', async () => {
    selectQueue.push(
      [{ id: ORG_ID, name: 'Doomed', slug: 'doomed', deleted_at: null }], // the org
      [{ user_id: ADMIN_USER }, { user_id: MEMBER_USER }], // memberships
      [{ user_id: ADMIN_USER }, { user_id: GROUP_ONLY_USER }], // org-scope group rows
    );
    const res = await app.inject({ method: 'DELETE', url: `/v1/platform/orgs/${ORG_ID}` });
    expect(res.statusCode).toBe(200);
    expect(calls.deletes).toContain('organization_memberships');
    expect(calls.deletes).toContain('account_group_memberships');
    // Per-account overrides and snapshots inside the org go too, so no
    // grant outlives the memberships.
    expect(calls.deletes).toContain('account_permissions');
    const cleared = invalidate.mock.calls.map(([u, o]) => `${u}:${o}`).sort();
    expect(cleared).toEqual(
      [ADMIN_USER, MEMBER_USER, GROUP_ONLY_USER].map((u) => `${u}:${ORG_ID}`).sort(),
    );
  });
});
