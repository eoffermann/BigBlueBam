import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// POST /v1/dm accepts a target who is a member of the caller's active org
// (an organization_memberships row), whatever their home org
// (users.org_id) is, and refuses a target who is not a member.

const ORG_TEAM = '22222222-2222-4222-8222-222222222222';
const ORG_HOME_OF_TARGET = '33333333-3333-4333-8333-333333333333';
const CALLER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TARGET = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    LOG_LEVEL: 'silent',
    BBB_PERMISSIONS_ENFORCE: 'warn',
    COOKIE_SECURE: false,
  },
}));
vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-db-mock.js');
  return { db: m.db, connection: { end: vi.fn() } };
});

import { reset } from './helpers/table-db-mock.js';
import dmRoutes from '../src/routes/dm.routes.js';

describe('DM targets are checked by membership in the active org', () => {
  let app: FastifyInstance;
  let targetIsTeamMember: boolean;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => undefined);
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = {
        id: CALLER,
        org_id: ORG_TEAM,
        active_org_id: ORG_TEAM,
        role: 'member',
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(dmRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    targetIsTeamMember = true;
    reset((call) => {
      if (call.op === 'select' && call.table === 'users') {
        // The target lookup filters on membership in the caller's org.
        const filtersOnMembership =
          (call.whereText ?? '').includes('organization_memberships') &&
          (call.whereText ?? '').includes(ORG_TEAM);
        if (filtersOnMembership && !targetIsTeamMember) return [];
        return [
          {
            id: TARGET,
            is_active: true,
            org_id: ORG_HOME_OF_TARGET,
            display_name: 'Bob',
          },
        ];
      }
      if (call.op === 'insert' && call.table === 'banter_channels') {
        return [{ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', org_id: ORG_TEAM, type: 'dm' }];
      }
      return [];
    });
  });

  it('creates the DM with an org member whose home org differs', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/dm',
      payload: { user_id: TARGET },
    });
    expect(res.body).not.toContain('Invalid DM target');
    expect([200, 201]).toContain(res.statusCode);
  });

  it('refuses a target who is not a member of the active org', async () => {
    targetIsTeamMember = false;
    const res = await app.inject({
      method: 'POST',
      url: '/v1/dm',
      payload: { user_id: TARGET },
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('Invalid DM target');
  });
});
