// A project-restricted API key cannot read task titles or counts outside
// its projects through the org-wide phrase routes. Neither
// POST /v1/expertise/for-topic nor GET /v1/tasks/analytics/count-by-phrase
// has a project guard or opts in with projectRestrictedKeyAllowed, so the
// auth plugin's final preHandler (enforceProjectRestrictedKey) refuses such
// a key before the handler runs. If either route ever opts in, it must
// apply the key's project_ids to its task query first; these tests fail
// until it does.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { createHash } from 'node:crypto';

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
vi.mock('../src/middleware/dual-read.js', () => ({
  shadowOnly: () => async () => {},
}));

import { calls, resetMockDb, setRows } from './helpers/table-mock-db.js';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJECT_P = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'bbam_project_restricted_key_value_0001';

function seed(projectIds: string[] | null) {
  setRows('api_keys', [
    {
      apiKey: {
        id: 'restricted-key',
        user_id: 'key-user',
        org_id: ORG,
        key_hash: `hash:${TOKEN}`,
        key_prefix: TOKEN.slice(0, 8),
        key_lookup: createHash('sha256').update(TOKEN).digest('hex'),
        scope: 'read',
        project_ids: projectIds,
        expires_at: null,
        rotated_at: null,
        rotation_grace_expires_at: null,
        minted_by: null,
      },
      user: {
        id: 'key-user',
        org_id: ORG,
        email: 'k@gilligantravel.example',
        display_name: 'Key User',
        avatar_url: null,
        timezone: 'UTC',
        is_active: true,
        is_superuser: false,
        kind: 'human',
      },
    },
  ]);
  setRows('organization_memberships', [{ org_id: ORG, is_default: true, joined_at: new Date(0) }]);
  setRows('account_group_memberships', [{ scope_id: ORG, legacy_role: 'member' }]);
}

async function buildApp(): Promise<FastifyInstance> {
  const { default: authPlugin } = await import('../src/plugins/auth.js');
  const { default: expertiseRoutes } = await import('../src/routes/expertise.routes.js');
  const { default: taskAnalyticsRoutes } = await import('../src/routes/task-analytics.routes.js');
  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(authPlugin);
  await app.register(expertiseRoutes);
  await app.register(taskAnalyticsRoutes);
  await app.ready();
  return app;
}

async function send(method: 'GET' | 'POST', url: string, payload?: unknown) {
  const app = await buildApp();
  const res = await app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${TOKEN}` },
    ...(payload ? { payload } : {}),
  });
  await app.close();
  return res;
}

const PHRASE_URL =
  '/v1/tasks/analytics/count-by-phrase?phrase=rescue&buckets=day&since=2026-04-01T00:00:00Z&until=2026-04-18T00:00:00Z';

/** Queries that reached the tasks table, directly or through raw SQL. */
function taskQueries() {
  return calls.filter((c) => c.table === 'tasks' || c.op === 'execute');
}

beforeEach(() => {
  resetMockDb();
});

describe('a project-restricted API key on the org-wide phrase routes', () => {
  it('is refused by the expertise route before any task is read', async () => {
    seed([PROJECT_P]);
    const res = await send('POST', '/v1/expertise/for-topic', { topic_query: 'rescue' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('API_KEY_PROJECT_RESTRICTED');
    expect(taskQueries()).toEqual([]);
  });

  it('is refused by the task phrase-count route before any task is counted', async () => {
    seed([PROJECT_P]);
    const res = await send('GET', PHRASE_URL);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('API_KEY_PROJECT_RESTRICTED');
    expect(taskQueries()).toEqual([]);
  });

  it('an unrestricted key still reaches both routes', async () => {
    seed(null);
    expect((await send('POST', '/v1/expertise/for-topic', { topic_query: 'rescue' })).statusCode).not.toBe(403);
    expect((await send('GET', PHRASE_URL)).statusCode).not.toBe(403);
  });
});
