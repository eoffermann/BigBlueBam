import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

// An API key minted for a member by someone else (api_keys.minted_by set to
// another user) acts as the member in the key's org only and carries no
// SuperUser powers, even when the member is a SuperUser now.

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

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MEMBER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ADMIN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TOKEN = 'bbam_abcdefghijklmnopqrstuvwxyz0123456789ABCD';

function seed(mintedBy: string | null) {
  setRows('api_keys', [
    {
      apiKey: {
        id: 'key-1',
        user_id: MEMBER,
        org_id: ORG_A,
        key_hash: 'hash',
        key_prefix: TOKEN.slice(0, 8),
        scope: 'admin',
        expires_at: null,
        rotated_at: null,
        rotation_grace_expires_at: null,
        minted_by: mintedBy,
      },
      user: {
        id: MEMBER,
        org_id: ORG_A,
        email: 'member@example.test',
        display_name: 'Member',
        avatar_url: null,
        timezone: 'UTC',
        is_active: true,
        is_superuser: true,
        kind: 'human',
      },
    },
  ]);
  setRows('organization_memberships', [
    { org_id: ORG_A, is_default: true, joined_at: new Date(0) },
    { org_id: ORG_B, is_default: false, joined_at: new Date(1000) },
  ]);
  setRows('account_group_memberships', [
    { scope_id: ORG_A, legacy_role: 'member' },
    { scope_id: ORG_B, legacy_role: 'owner' },
  ]);
}

async function whoami() {
  const { default: authPlugin } = await import('../src/plugins/auth.js');
  const app = Fastify();
  await app.register(cookie);
  await app.register(authPlugin);
  app.get('/whoami', async (request) => request.user);
  await app.ready();
  const res = await app.inject({
    method: 'GET',
    url: '/whoami',
    headers: { authorization: `Bearer ${TOKEN}`, 'x-org-id': ORG_B },
  });
  await app.close();
  return res.json() as { id: string; org_id: string; role: string; is_superuser: boolean };
}

afterEach(() => resetMockDb());

describe('API key minted for a member by someone else', () => {
  it('acts as the member in the key org only, without SuperUser powers', async () => {
    seed(ADMIN);
    const user = await whoami();
    expect(user.id).toBe(MEMBER);
    expect(user.is_superuser).toBe(false);
    expect(user.org_id).toBe(ORG_A);
    expect(user.role).toBe('member');
  });

  it('leaves a key the SuperUser minted for themselves unchanged', async () => {
    seed(null);
    const user = await whoami();
    expect(user.is_superuser).toBe(true);
    expect(user.org_id).toBe(ORG_B);
  });
});

describe('createMemberApiKey records the minter', () => {
  it('stores the caller as minted_by', async () => {
    setRows('users', [{ id: MEMBER, is_superuser: false }]);
    setRows('organization_memberships', [{ id: 'm', user_id: MEMBER, org_id: ORG_A, version: 1 }]);
    setRows('account_group_memberships', (call) => {
      const isAdminQuery = call.params.includes(ADMIN);
      return isAdminQuery
        ? [{ org_id: ORG_A, scope_id: ORG_A, legacy_role: 'owner' }]
        : [{ scope_id: ORG_A, legacy_role: 'member' }];
    });
    const { writes } = await import('./helpers/table-mock-db.js');
    const svc = await import('../src/services/org.service.js');
    await svc.createMemberApiKey(
      ORG_A,
      MEMBER,
      { name: 'k', scope: 'read' },
      { callerUserId: ADMIN, callerRole: 'owner', callerIsSuperuser: false },
    );
    const inserts = writes('insert', 'api_keys');
    expect(inserts).toHaveLength(1);
    expect((inserts[0]!.values as Record<string, unknown>).minted_by).toBe(ADMIN);
  });
});
