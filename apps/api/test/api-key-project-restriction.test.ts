import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { createHash } from 'node:crypto';

// An API key created with project_ids = [P] reaches project P only:
//  - project guards (requireProjectAccess, requireProjectAccessForEntity)
//    refuse any other project, even one the key's user belongs to;
//  - routes with no project guard refuse the key, except routes marked as
//    open to project-restricted keys (GET /auth/me);
//  - keys without project_ids are unaffected.

vi.mock('argon2', () => ({
  default: { verify: vi.fn(async (hash: string, token: string) => hash === `hash:${token}`), hash: vi.fn() },
}));
vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: m.testEnv };
});

import { resetMockDb, setRows } from './helpers/table-mock-db.js';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJECT_P = '11111111-1111-4111-8111-111111111111';
const PROJECT_Q = '22222222-2222-4222-8222-222222222222';
const TASK_IN_Q = '33333333-3333-4333-8333-333333333333';
const TOKEN = 'bbam_project_restricted_key_value_0000';

function seed(projectIds: string[] | null, isSuperuser = false) {
  setRows('api_keys', [
    {
      apiKey: {
        id: 'restricted-key',
        user_id: 'owner-user',
        org_id: ORG,
        key_hash: `hash:${TOKEN}`,
        key_prefix: TOKEN.slice(0, 8),
        key_lookup: createHash('sha256').update(TOKEN).digest('hex'),
        scope: 'read_write',
        project_ids: projectIds,
        expires_at: null,
        rotated_at: null,
        rotation_grace_expires_at: null,
        minted_by: null,
      },
      user: {
        id: 'owner-user',
        org_id: ORG,
        email: 'o@a.example',
        display_name: 'Owner',
        avatar_url: null,
        timezone: 'UTC',
        is_active: true,
        is_superuser: isSuperuser,
        kind: 'human',
      },
    },
  ]);
  setRows('organization_memberships', [{ org_id: ORG, is_default: true, joined_at: new Date(0) }]);
  setRows('account_group_memberships', [{ scope_id: ORG, legacy_role: 'owner' }]);
  // Both projects are in the org and the key's user is a member of both.
  setRows('projects', [{ org_id: ORG }]);
  setRows('project_memberships', [{ user_id: 'owner-user', role: 'member' }]);
  setRows('tasks', [{ project_id: PROJECT_Q }]);
}

async function buildApp(): Promise<FastifyInstance> {
  const { default: authPlugin, requireAuth } = await import('../src/plugins/auth.js');
  const { requireProjectAccess, requireProjectAccessForEntity } = await import('../src/middleware/authorize.js');
  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(authPlugin);
  app.get<{ Params: { id: string } }>(
    '/projects/:id/probe',
    { preHandler: [requireAuth, requireProjectAccess('id')] },
    async () => ({ ok: true }),
  );
  app.get<{ Params: { id: string } }>(
    '/tasks/:id/probe',
    { preHandler: [requireAuth, requireProjectAccessForEntity('task')] },
    async () => ({ ok: true }),
  );
  app.get('/org/probe', { preHandler: [requireAuth] }, async () => ({ ok: true }));
  app.get('/me/probe', { preHandler: [requireAuth], config: { projectRestrictedKeyAllowed: true } }, async () => ({
    ok: true,
  }));
  await app.ready();
  return app;
}

async function get(url: string) {
  const app = await buildApp();
  const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${TOKEN}` } });
  await app.close();
  return res;
}

beforeEach(() => {
  resetMockDb();
});

describe('project-restricted API keys', () => {
  it('refuse a project outside the key restriction', async () => {
    seed([PROJECT_P]);
    expect([403, 404]).toContain((await get(`/projects/${PROJECT_Q}/probe`)).statusCode);
  });

  it('refuse an entity in a project outside the key restriction', async () => {
    seed([PROJECT_P]);
    expect([403, 404]).toContain((await get(`/tasks/${TASK_IN_Q}/probe`)).statusCode);
  });

  it('refuse other projects for a SuperUser key too', async () => {
    seed([PROJECT_P], true);
    expect([403, 404]).toContain((await get(`/projects/${PROJECT_Q}/probe`)).statusCode);
  });

  it('reach the project the key is restricted to', async () => {
    seed([PROJECT_P]);
    expect((await get(`/projects/${PROJECT_P}/probe`)).statusCode).toBe(200);
  });

  it('refuse routes without a project guard', async () => {
    seed([PROJECT_P]);
    const res = await get('/org/probe');
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('API_KEY_PROJECT_RESTRICTED');
  });

  it('may use routes open to restricted keys', async () => {
    seed([PROJECT_P]);
    expect((await get('/me/probe')).statusCode).toBe(200);
  });

  it('leave unrestricted keys alone', async () => {
    seed(null);
    expect((await get(`/projects/${PROJECT_Q}/probe`)).statusCode).toBe(200);
    expect((await get('/org/probe')).statusCode).toBe(200);
  });
});
