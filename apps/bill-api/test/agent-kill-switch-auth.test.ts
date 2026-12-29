import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

// When an org admin disables an agent (agent_policies.enabled = false), the
// agent's API key stops working in the product apis too: bill-api's real
// auth plugin answers 403 AGENT_DISABLED. bill-api stands in for every
// product api auth plugin; apps/api/test/agent-kill-switch-coverage.test.ts
// checks that each of them carries the same check. Only the database is
// mocked.

const ORG = '11111111-1111-4111-8111-111111111111';
const AGENT = '44444444-4444-4444-8444-444444444444';
const TOKEN = 'bbam_svc_abcdefghijklmnopqrstuvwxyz0123456789';

const { state } = vi.hoisted(() => ({
  state: { agentDisabled: false as boolean | undefined, lookup: '' },
}));

vi.mock('argon2', () => ({ default: { verify: vi.fn(async () => true), hash: vi.fn() } }));

function keyRow() {
  return {
    apiKey: {
      id: 'key-1',
      user_id: AGENT,
      key_hash: 'hash',
      key_prefix: TOKEN.slice(0, 8),
      // Found by its lookup hash, as the shared API key rules do.
      key_lookup: state.lookup,
      scope: 'read_write',
      expires_at: null,
      minted_by: null,
    },
    user: {
      id: AGENT,
      org_id: ORG,
      email: 'agent@example.com',
      display_name: 'Agent',
      avatar_url: null,
      timezone: 'UTC',
      is_active: true,
      is_superuser: false,
    },
    agent_disabled: state.agentDisabled,
  };
}

const memberships = [{ org_id: ORG, role: 'member', is_default: true, joined_at: new Date(2026, 0, 1) }];

function chain(kind: 'key' | 'other') {
  const c = Object.assign(Promise.resolve(memberships), {
    from: () => c,
    innerJoin: () => c,
    leftJoin: () => c,
    where: () => c,
    orderBy: () => c,
    set: () => c,
    catch: () => Promise.resolve(),
    limit: async () => (kind === 'key' ? [keyRow()] : memberships),
  });
  return c;
}

vi.mock('../src/db/index.js', () => ({
  db: {
    select: (cols?: Record<string, unknown>) => chain(cols && 'apiKey' in cols ? 'key' : 'other'),
    update: () => chain('other'),
    execute: () => Promise.resolve([]),
  },
}));

import { apiKeyLookupHash } from '@bigbluebam/shared';
import authPlugin, { requireAuth } from '../src/plugins/auth.js';

describe('bill-api auth: agent kill switch', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    state.lookup = await apiKeyLookupHash(TOKEN);
    app = Fastify({ logger: false });
    await app.register(cookie);
    await app.register(authPlugin);
    app.get('/whoami', { preHandler: [requireAuth] }, async (request) => request.user);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  it('refuses the key of a disabled agent with 403 AGENT_DISABLED', async () => {
    state.agentDisabled = true;
    const res = await app.inject({ method: 'GET', url: '/whoami', headers: { authorization: `Bearer ${TOKEN}` } });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('AGENT_DISABLED');
  });

  it('lets an enabled agent through', async () => {
    state.agentDisabled = false;
    const res = await app.inject({ method: 'GET', url: '/whoami', headers: { authorization: `Bearer ${TOKEN}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(AGENT);
  });

  it('lets a key with no policy row through', async () => {
    state.agentDisabled = undefined;
    const res = await app.inject({ method: 'GET', url: '/whoami', headers: { authorization: `Bearer ${TOKEN}` } });
    expect(res.statusCode).toBe(200);
  });
});
