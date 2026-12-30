import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { createHash } from 'node:crypto';

// bond-api applies the shared API key rules (@bigbluebam/shared), like the
// api and every other product api:
//  - every service-account key authenticates, however many share the
//    'bbam_svc' prefix, and a key with key_lookup costs one Argon2 check;
//  - a key acts in the org it was minted for; X-Org-Id cannot move it, and
//    a user who left that org gets 403;
//  - a 'read' key cannot write, and a project-restricted key is refused;
//  - a rotated key stops when its grace window ends.

const { verify } = vi.hoisted(() => ({
  verify: vi.fn(async (hash: string, token: string) => hash === `hash:${token}`),
}));
vi.mock('argon2', () => ({ default: { verify, hash: vi.fn() }, verify, hash: vi.fn() }));
vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    BBB_API_INTERNAL_URL: 'http://api:4000',
    COOKIE_SECURE: false,
    LOG_LEVEL: 'silent',
  },
}));

const { state } = vi.hoisted(() => ({
  state: { tables: {} as Record<string, unknown[]>, updates: [] as Array<{ table: string; set: unknown }> },
}));

vi.mock('../src/db/index.js', async () => {
  const { getTableName } = await import('drizzle-orm');
  function nameOf(t: unknown): string {
    try {
      return getTableName(t as never);
    } catch {
      return '';
    }
  }
  function chain(op: 'select' | 'update', initial = '') {
    let table = initial;
    const c: Record<string, unknown> = {};
    for (const m of ['innerJoin', 'leftJoin', 'where', 'orderBy', 'limit']) c[m] = () => c;
    c.from = (t: unknown) => {
      table = nameOf(t);
      return c;
    };
    c.set = (v: unknown) => {
      state.updates.push({ table, set: v });
      return c;
    };
    c.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve(op === 'select' ? (state.tables[table] ?? []) : []).then(res, rej);
    c.catch = () => c;
    return c;
  }
  return {
    db: {
      select: () => chain('select'),
      update: (t: unknown) => chain('update', nameOf(t)),
      execute: async () => [],
    },
    connection: { end: vi.fn() },
  };
});

import authPlugin, { requireAuth, requireScope } from '../src/plugins/auth.js';

const ORG_A = '00000000-0000-4000-8000-0000000000a1';
const ORG_B = '00000000-0000-4000-8000-0000000000b1';
const DAY = 86_400_000;

function sha(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function userRow(id: string, org = ORG_A, extra: Record<string, unknown> = {}) {
  return {
    id,
    org_id: org,
    email: `${id.slice(0, 6)}@example.test`,
    display_name: 'User',
    avatar_url: null,
    timezone: 'UTC',
    is_active: true,
    is_superuser: false,
    ...extra,
  };
}

function keyRow(id: string, token: string, extra: Record<string, unknown> = {}, user = userRow(`user-${id}`)) {
  return {
    apiKey: {
      id,
      user_id: user.id,
      org_id: ORG_A,
      key_prefix: token.slice(0, 8),
      key_lookup: null,
      key_hash: `hash:${token}`,
      scope: 'read_write',
      project_ids: null,
      expires_at: null,
      rotated_at: null,
      rotation_grace_expires_at: null,
      minted_by: null,
      ...extra,
    },
    user,
  };
}

function memberships(...orgs: string[]) {
  return orgs.map((org_id, i) => ({ org_id, role: 'member', is_default: i === 0, joined_at: new Date(i * 1000) }));
}

let app: FastifyInstance;

beforeAll(async () => {
  app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(authPlugin);
  app.get('/whoami', { preHandler: [requireAuth] }, async (req) => ({ id: req.user!.id, org_id: req.user!.org_id }));
  app.post('/thing', { preHandler: [requireAuth] }, async () => ({ ok: true }));
  app.post('/lookup', { preHandler: [requireAuth], config: { readScopeAllowed: true } }, async () => ({ ok: true }));
  app.get('/admin', { preHandler: [requireAuth, requireScope('admin')] }, async () => ({ ok: true }));
  await app.ready();
});
afterAll(() => app.close());

beforeEach(() => {
  verify.mockClear();
  state.updates.length = 0;
  state.tables = { organization_memberships: memberships(ORG_A) };
});

function call(method: 'GET' | 'POST', url: string, token: string, headers: Record<string, string> = {}) {
  return app.inject({ method, url, headers: { authorization: `Bearer ${token}`, ...headers } });
}

describe('service-account keys sharing the bbam_svc prefix', () => {
  const tokens = [1, 2, 3, 4, 5].map((i) => `bbam_svc_token_for_service_account_${i}`);

  it('authenticates every one of five legacy keys', async () => {
    for (const [i, token] of tokens.entries()) {
      state.tables.api_keys = tokens.map((t, j) => keyRow(`k${j}`, t));
      const res = await call('GET', '/whoami', token);
      expect(res.statusCode).toBe(200);
      expect(res.json().id).toBe(`user-k${i}`);
    }
    // First use records each legacy key's lookup hash.
    expect(state.updates.some((u) => u.table === 'api_keys' && (u.set as { key_lookup?: string }).key_lookup === sha(tokens[4]!))).toBe(true);
  });

  it('checks only the matching row for a key with key_lookup', async () => {
    state.tables.api_keys = tokens.map((t, j) => keyRow(`k${j}`, t, { key_lookup: sha(t) }));
    const res = await call('GET', '/whoami', tokens[3]!);
    expect(res.statusCode).toBe(200);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('runs no Argon2 check for a made-up token against keys with key_lookup', async () => {
    state.tables.api_keys = tokens.map((t, j) => keyRow(`k${j}`, t, { key_lookup: sha(t) }));
    const res = await call('GET', '/whoami', 'bbam_svc_madeupmadeupmadeup');
    expect(res.statusCode).toBe(401);
    expect(verify).not.toHaveBeenCalled();
  });
});

describe('legacy service-account keys (no key_lookup yet)', () => {
  it('a token that keeps failing does not stop other legacy keys from authenticating', async () => {
    const good = 'bbam_svc_live_legacy_runner_token_aaaa';
    state.tables.api_keys = [keyRow('a', 'bbam_svc_other_legacy_value'), keyRow('live', good)];
    for (let i = 0; i < 15; i++) {
      expect((await call('GET', '/whoami', 'bbam_svc_stale_predecessor_token_bbbb')).statusCode).toBe(401);
    }
    const res = await call('GET', '/whoami', good);
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe('user-live');
  });

  it('reaches a live legacy key that is past the first legacy window', async () => {
    const live = 'bbam_svc_live_runner_past_window_cccc';
    // Twelve dormant legacy keys sort first (newer last_used_at); the live key last.
    state.tables.api_keys = [
      ...Array.from({ length: 12 }, (_, i) => keyRow(`dormant${i}`, `bbam_svc_dormant_key_${i}`)),
      keyRow('live', live),
    ];
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      verify.mockClear();
      statuses.push((await call('GET', '/whoami', live)).statusCode);
      expect(verify.mock.calls.length).toBeLessThanOrEqual(8);
      if (statuses[statuses.length - 1] === 200) break;
    }
    expect(statuses[statuses.length - 1]).toBe(200);
  });

  it('stops Argon2 checks for an unknown token once every legacy key was checked', async () => {
    state.tables.api_keys = Array.from({ length: 10 }, (_, i) => keyRow(`k${i}`, `bbam_svc_legacy_bucket_${i}`));
    const counts: number[] = [];
    for (let i = 0; i < 3; i++) {
      verify.mockClear();
      expect((await call('GET', '/whoami', 'bbam_svc_unknown_token_dddd')).statusCode).toBe(401);
      counts.push(verify.mock.calls.length);
    }
    expect(counts).toEqual([8, 2, 0]);
  });
});

describe('API key org', () => {
  const token = 'Kq9xYz12_rest_of_a_random_user_api_key_value';

  it('acts in the key org when no X-Org-Id is sent', async () => {
    state.tables.organization_memberships = memberships(ORG_A, ORG_B);
    state.tables.api_keys = [keyRow('k', token, { org_id: ORG_B, key_lookup: sha(token) })];
    const res = await call('GET', '/whoami', token);
    expect(res.statusCode).toBe(200);
    expect(res.json().org_id).toBe(ORG_B);
  });

  it('ignores X-Org-Id naming another org the user belongs to', async () => {
    state.tables.organization_memberships = memberships(ORG_A, ORG_B);
    state.tables.api_keys = [keyRow('k', token, { org_id: ORG_A, key_lookup: sha(token) })];
    const res = await call('GET', '/whoami', token, { 'x-org-id': ORG_B });
    if (res.statusCode === 200) expect(res.json().org_id).toBe(ORG_A);
    else expect([401, 403]).toContain(res.statusCode);
  });

  it('refuses a key whose user has left the key org', async () => {
    state.tables.organization_memberships = memberships(ORG_A);
    state.tables.api_keys = [keyRow('k', token, { org_id: ORG_B, key_lookup: sha(token) })];
    expect((await call('GET', '/whoami', token)).statusCode).toBe(403);
  });

  it('lets a SuperUser key pick an org with X-Org-Id', async () => {
    state.tables.organization_memberships = memberships(ORG_A, ORG_B);
    state.tables.api_keys = [
      keyRow('k', token, { org_id: ORG_A, key_lookup: sha(token) }, userRow('su', ORG_A, { is_superuser: true })),
    ];
    const res = await call('GET', '/whoami', token, { 'x-org-id': ORG_B });
    expect(res.statusCode).toBe(200);
    expect(res.json().org_id).toBe(ORG_B);
  });
});

describe('API key scope and project restriction', () => {
  const token = 'bbam_scope_test_key_value_0000000000';

  it('lets a read key read but not write', async () => {
    state.tables.api_keys = [keyRow('k', token, { scope: 'read', key_lookup: sha(token) })];
    expect((await call('GET', '/whoami', token)).statusCode).toBe(200);
    const post = await call('POST', '/thing', token);
    expect(post.statusCode).toBe(403);
    expect(post.json().error.code).toBe('API_KEY_READ_ONLY');
  });

  it('lets a read key use a POST route marked read-only', async () => {
    state.tables.api_keys = [keyRow('k', token, { scope: 'read', key_lookup: sha(token) })];
    expect((await call('POST', '/lookup', token)).statusCode).toBe(200);
  });

  it('lets a read_write key write', async () => {
    state.tables.api_keys = [keyRow('k', token, { scope: 'read_write', key_lookup: sha(token) })];
    expect((await call('POST', '/thing', token)).statusCode).toBe(200);
  });

  it('holds a SuperUser key to its scope', async () => {
    state.tables.api_keys = [
      keyRow('k', token, { scope: 'read_write', key_lookup: sha(token) }, userRow('su', ORG_A, { is_superuser: true })),
    ];
    expect((await call('GET', '/admin', token)).statusCode).toBe(403);
  });

  it('refuses a project-restricted key', async () => {
    state.tables.api_keys = [keyRow('k', token, { project_ids: [ORG_B], key_lookup: sha(token) })];
    const res = await call('GET', '/whoami', token);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('API_KEY_PROJECT_RESTRICTED');
  });
});

describe('impersonation with an API key', () => {
  const token = 'bbam_superuser_own_key_for_impersonation';
  const TARGET = '00000000-0000-4000-8000-00000000c0de';

  function seedImpersonation(scope: string) {
    state.tables.api_keys = [
      keyRow('su-key', token, { scope, key_lookup: sha(token) }, userRow('su', ORG_A, { is_superuser: true })),
    ];
    state.tables.users = [userRow(TARGET)];
    state.tables.impersonation_sessions = [{ id: 'imp-1' }];
  }

  it('keeps the key scope: a read_write key cannot reach admin routes as the target', async () => {
    seedImpersonation('read_write');
    const res = await call('GET', '/admin', token, { 'x-impersonate-user': TARGET });
    expect(res.statusCode).toBe(403);
  });

  it('lets an admin key reach admin routes as the target', async () => {
    seedImpersonation('admin');
    const res = await call('GET', '/admin', token, { 'x-impersonate-user': TARGET });
    expect(res.statusCode).toBe(200);
  });

  it('acts as the target with a read_write key on ordinary routes', async () => {
    seedImpersonation('read_write');
    const res = await call('GET', '/whoami', token, { 'x-impersonate-user': TARGET });
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(TARGET);
  });
});

describe('API key rotation', () => {
  const token = 'bbam_svc_rotated_predecessor_value';

  it('refuses a rotated key with no expiry after its grace window', async () => {
    state.tables.api_keys = [
      keyRow('old', token, {
        key_lookup: sha(token),
        rotated_at: new Date(Date.now() - 30 * DAY),
        rotation_grace_expires_at: new Date(Date.now() - 23 * DAY),
      }),
    ];
    expect((await call('GET', '/whoami', token)).statusCode).toBe(401);
  });

  it('accepts a rotated key inside its grace window', async () => {
    state.tables.api_keys = [
      keyRow('old', token, {
        key_lookup: sha(token),
        rotated_at: new Date(Date.now() - DAY),
        rotation_grace_expires_at: new Date(Date.now() + DAY),
      }),
    ];
    expect((await call('GET', '/whoami', token)).statusCode).toBe(200);
  });
});
