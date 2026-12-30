// A session whose user holds no org membership is refused (401/403), not
// mapped onto users.org_id (the home org). Removing a member from their only
// org deletes their membership row; their old cookie must not keep working
// with member access to that org. A user who does hold a membership keeps
// resolving into it.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { getTableName } from 'drizzle-orm';

const REMOVED_FROM_ORG = '00000000-0000-4000-8000-00000000000a';
const USER_ID = '00000000-0000-4000-8000-0000000014a1';

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    BBB_API_INTERNAL_URL: 'http://api:4000',
    COOKIE_SECURE: false,
  },
}));

const TABLES: Record<string, unknown[]> = {
  sessions: [
    {
      session: { id: 'old-session', user_id: USER_ID, expires_at: new Date(Date.now() + 86_400_000) },
      user: {
        id: USER_ID,
        org_id: REMOVED_FROM_ORG,
        email: 'former@org-a.example',
        display_name: 'Former Employee',
        avatar_url: null,
        timezone: 'UTC',
        is_active: true,
        is_superuser: false,
      },
    },
  ],
  organization_memberships: [],
};

vi.mock('../src/db/index.js', () => {
  function chain() {
    const obj: Record<string, unknown> = {};
    let table = '';
    obj.from = (t: unknown) => {
      try {
        table = getTableName(t as never);
      } catch {
        table = '';
      }
      return obj;
    };
    for (const m of ['innerJoin', 'leftJoin', 'where', 'orderBy', 'limit', 'set']) obj[m] = () => obj;
    obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve(TABLES[table] ?? []).then(res, rej);
    obj.catch = () => obj;
    return obj;
  }
  const db = { select: () => chain(), update: () => chain(), insert: () => chain(), execute: async () => [] };
  return { db, connection: { end: async () => {} } };
});

async function probe() {
  const { default: authPlugin, requireAuth } = await import('../src/plugins/auth.js');
  const app = Fastify();
  await app.register(cookie);
  await app.register(authPlugin);
  app.get('/probe', { preHandler: [requireAuth] }, async (request) => ({
    org_id: request.user?.org_id,
    role: request.user?.role,
  }));
  await app.ready();
  const res = await app.inject({
    method: 'GET',
    url: '/probe',
    headers: { cookie: 'session=old-session' },
  });
  await app.close();
  return res;
}

describe('satellite auth requires an org membership', () => {
  beforeEach(() => {
    TABLES.organization_memberships = [];
  });

  it('refuses a session whose user has no membership, instead of using the home org', async () => {
    const res = await probe();
    expect([401, 403]).toContain(res.statusCode);
    expect(res.body).not.toContain(REMOVED_FROM_ORG);
  });

  it('resolves a member into the org they belong to', async () => {
    const OTHER_ORG = '00000000-0000-4000-8000-00000000000b';
    TABLES.organization_memberships = [
      { org_id: OTHER_ORG, role: 'admin', is_default: true, joined_at: new Date(0) },
    ];
    const res = await probe();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ org_id: OTHER_ORG, role: 'admin' });
  });
});
