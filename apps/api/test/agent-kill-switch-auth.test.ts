import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

// When an org admin disables an agent (agent_policies.enabled = false), the
// agent's API key stops working for REST calls too, not only for MCP tool
// calls: the auth plugin answers 403 AGENT_DISABLED. An agent whose policy is
// enabled, and every human key, authenticate as before.

vi.mock('argon2', () => ({ default: { verify: vi.fn(async () => true), hash: vi.fn() } }));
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
const AGENT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const TOKEN = 'bbam_svc_abcdefghijklmnopqrstuvwxyz0123456789';

function seed(agentDisabled: boolean | undefined) {
  setRows('api_keys', [
    {
      apiKey: {
        id: 'key-1',
        user_id: AGENT,
        org_id: ORG,
        key_hash: 'hash',
        key_prefix: TOKEN.slice(0, 8),
        scope: 'read_write',
        expires_at: null,
        rotated_at: null,
        rotation_grace_expires_at: null,
        minted_by: null,
      },
      user: {
        id: AGENT,
        org_id: ORG,
        email: 'agent@example.test',
        display_name: 'Agent',
        avatar_url: null,
        timezone: 'UTC',
        is_active: true,
        is_superuser: false,
        kind: 'agent',
      },
      agent_disabled: agentDisabled,
    },
  ]);
  setRows('organization_memberships', [{ org_id: ORG, is_default: true, joined_at: new Date(0) }]);
  setRows('account_group_memberships', [{ scope_id: ORG, legacy_role: 'member' }]);
}

async function call() {
  const { default: authPlugin, requireAuth } = await import('../src/plugins/auth.js');
  const app = Fastify();
  await app.register(cookie);
  await app.register(authPlugin);
  app.get('/whoami', { preHandler: [requireAuth] }, async (request) => request.user);
  await app.ready();
  const res = await app.inject({
    method: 'GET',
    url: '/whoami',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  await app.close();
  return res;
}

afterEach(() => resetMockDb());

describe('agent kill switch in the api auth plugin', () => {
  it('refuses the key of a disabled agent with 403 AGENT_DISABLED', async () => {
    seed(true);
    const res = await call();
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('AGENT_DISABLED');
  });

  it('lets an enabled agent through', async () => {
    seed(false);
    const res = await call();
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(AGENT);
  });

  it('lets a key with no policy row through', async () => {
    seed(undefined);
    const res = await call();
    expect(res.statusCode).toBe(200);
  });
});
