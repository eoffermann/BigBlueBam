// Rotating a service account's key mints a new key, so the account must
// still be a member of its owner org (users.org_id is only the org that
// created it). Once removed from that org, rotation is a 404.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/route-table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/route-table-mock-db.js');
  return { env: { ...m.testEnv, API_KEY_ROTATION_GRACE_MS: 60_000 } };
});
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => undefined,
  requireWebSession: async () => undefined,
  requireScope: () => async () => undefined,
}));
vi.mock('argon2', () => ({ default: { hash: vi.fn(async () => 'hash') } }));

import { resetMockDb, setRows, writesTo } from './helpers/route-table-mock-db.js';

const ORG = '4a000000-0000-4000-8000-000000000001';
const SVC = '4b000000-0000-4000-8000-000000000001';
const ADMIN = '4b000000-0000-4000-8000-000000000002';
const KEY = '4c000000-0000-4000-8000-000000000001';

async function rotate() {
  const app = Fastify({ logger: false });
  app.decorate('requireCan', () => async () => undefined);
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req) => {
    (req as unknown as { user: unknown }).user = {
      id: ADMIN,
      org_id: ORG,
      active_org_id: ORG,
      role: 'admin',
      kind: 'human',
      is_superuser: false,
      api_key_scope: null,
    };
  });
  await app.register((await import('../src/routes/service-account.routes.js')).default);
  await app.ready();
  const res = await app.inject({ method: 'POST', url: `/auth/service-accounts/${SVC}/rotate` });
  await app.close();
  return res;
}

beforeEach(() => {
  resetMockDb();
  setRows('users', [
    { id: SVC, org_id: ORG, kind: 'service', display_name: 'Deploy bot', created_by: ADMIN },
  ]);
  setRows('api_keys', [
    {
      id: KEY,
      user_id: SVC,
      org_id: ORG,
      name: 'Deploy bot',
      scope: 'read_write',
      project_ids: null,
      expires_at: null,
      created_at: new Date(0),
    },
  ]);
});

describe('POST /auth/service-accounts/:id/rotate', () => {
  it('rotates the key of a service account that is a member of the org', async () => {
    setRows('organization_memberships', [{ user_id: SVC, org_id: ORG }]);
    const res = await rotate();
    expect(res.statusCode, res.body).toBe(201);
    expect(writesTo('api_keys').some((c) => c.op === 'insert')).toBe(true);
  });

  it('is a 404 for a service account removed from the org, and mints nothing', async () => {
    setRows('organization_memberships', []);
    const res = await rotate();
    expect(res.statusCode).toBe(404);
    expect(writesTo('api_keys')).toHaveLength(0);
  });
});
