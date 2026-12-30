import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { createHash } from 'node:crypto';

// How the api auth plugin finds and accepts an API key:
//  - each token matches one row by key_lookup (SHA-256 of the token), so a
//    made-up token costs no Argon2 work against keys minted with a lookup;
//  - keys minted before key_lookup existed still authenticate through the
//    old 8-char prefix bucket, with a bounded number of checks, and get
//    their key_lookup filled in on first use;
//  - a rotated key stops at the end of its grace window, even with no
//    expires_at, and an expired key is never revived;
//  - a key acts in its own org, and is refused once its user leaves that org.

const { verify } = vi.hoisted(() => ({
  verify: vi.fn(async (hash: string, token: string) => hash === `hash:${token}`),
}));
vi.mock('argon2', () => ({ default: { verify, hash: vi.fn() } }));
vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: m.testEnv };
});

import { resetMockDb, setRows, writes } from './helpers/table-mock-db.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DAY = 86_400_000;

function sha(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function userRow(id: string, org = ORG_A) {
  return {
    id,
    org_id: org,
    email: `${id}@example.test`,
    display_name: id,
    avatar_url: null,
    timezone: 'UTC',
    is_active: true,
    is_superuser: false,
    kind: 'service' as const,
  };
}

function keyRow(id: string, token: string, extra: Record<string, unknown> = {}) {
  return {
    apiKey: {
      id,
      user_id: `user-${id}`,
      org_id: ORG_A,
      key_hash: `hash:${token}`,
      key_prefix: token.slice(0, 8),
      key_lookup: null,
      scope: 'read_write',
      project_ids: null,
      expires_at: null,
      rotated_at: null,
      rotation_grace_expires_at: null,
      minted_by: null,
      ...extra,
    },
    user: userRow(`user-${id}`),
  };
}

async function buildApp(): Promise<FastifyInstance> {
  const { default: authPlugin, requireAuth } = await import('../src/plugins/auth.js');
  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(authPlugin);
  app.get('/whoami', { preHandler: [requireAuth] }, async (req) => ({
    id: req.user?.id,
    org_id: req.user?.org_id,
  }));
  await app.ready();
  return app;
}

async function call(token: string, headers: Record<string, string> = {}) {
  const app = await buildApp();
  const res = await app.inject({
    method: 'GET',
    url: '/whoami',
    headers: { authorization: `Bearer ${token}`, ...headers },
  });
  await app.close();
  return res;
}

beforeEach(() => {
  resetMockDb();
  verify.mockClear();
  setRows('organization_memberships', [{ org_id: ORG_A, is_default: true, joined_at: new Date(0) }]);
  setRows('account_group_memberships', [{ scope_id: ORG_A, legacy_role: 'member' }]);
});

describe('API key lookup', () => {
  it('authenticates a key by its key_lookup with one Argon2 check', async () => {
    const token = 'bbam_svc_new_style_service_key_value_0001';
    const others = Array.from({ length: 20 }, (_, i) =>
      keyRow(`o${i}`, `bbam_svc_other_${i}`, { key_lookup: sha(`bbam_svc_other_${i}`) }),
    );
    setRows('api_keys', [...others, keyRow('mine', token, { key_lookup: sha(token) })]);
    const res = await call(token);
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe('user-mine');
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('runs no Argon2 check for a made-up service token when keys carry a lookup', async () => {
    setRows(
      'api_keys',
      Array.from({ length: 64 }, (_, i) =>
        keyRow(`k${i}`, `bbam_svc_real_${i}`, { key_lookup: sha(`bbam_svc_real_${i}`), scope: 'read' }),
      ),
    );
    const res = await call('bbam_svc_madeupmadeupmadeupmadeup');
    expect(res.statusCode).toBe(401);
    expect(verify.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('authenticates every legacy service key that shares the bbam_svc prefix', async () => {
    const tokens = [1, 2, 3, 4, 5].map((i) => `bbam_svc_legacy_service_account_${i}`);
    for (const [i, token] of tokens.entries()) {
      resetMockDb();
      setRows('organization_memberships', [{ org_id: ORG_A, is_default: true, joined_at: new Date(0) }]);
      setRows('api_keys', tokens.map((t, j) => keyRow(`k${j}`, t)));
      const res = await call(token);
      expect(res.statusCode).toBe(200);
      expect(res.json().id).toBe(`user-k${i}`);
      // First use records the key's lookup so later requests skip the bucket.
      const backfill = writes('update', 'api_keys').find((c) => c.set && 'key_lookup' in c.set);
      expect(backfill?.set?.key_lookup).toBe(sha(token));
    }
  });

  it('bounds the checks a made-up token causes against legacy rows', async () => {
    setRows('api_keys', Array.from({ length: 40 }, (_, i) => keyRow(`k${i}`, `bbam_svc_legacy_${i}`)));
    const res = await call('bbam_svc_madeupmadeupmadeupmadeup');
    expect(res.statusCode).toBe(401);
    expect(verify.mock.calls.length).toBeLessThanOrEqual(8);
  });
});

describe('API key rotation', () => {
  it('rejects a rotated key with no expiry once its grace window has ended', async () => {
    const token = 'bbam_svc_rotated_predecessor_token';
    const now = Date.now();
    setRows('api_keys', [
      keyRow('old', token, {
        key_lookup: sha(token),
        rotated_at: new Date(now - 30 * DAY),
        rotation_grace_expires_at: new Date(now - 23 * DAY),
      }),
    ]);
    expect((await call(token)).statusCode).toBe(401);
  });

  it('rejects a legacy rotated key once its grace window has ended', async () => {
    const token = 'bbam_svc_rotated_legacy_predecessor';
    const now = Date.now();
    setRows('api_keys', [
      keyRow('old', token, {
        rotated_at: new Date(now - 30 * DAY),
        rotation_grace_expires_at: new Date(now - 23 * DAY),
      }),
    ]);
    expect((await call(token)).statusCode).toBe(401);
  });

  it('keeps a rotated key working inside its grace window', async () => {
    const token = 'bbam_svc_rotated_within_grace';
    const now = Date.now();
    setRows('api_keys', [
      keyRow('old', token, {
        key_lookup: sha(token),
        rotated_at: new Date(now - DAY),
        rotation_grace_expires_at: new Date(now + 6 * DAY),
      }),
    ]);
    expect((await call(token)).statusCode).toBe(200);
  });

  it('never revives an expired key through a grace window', async () => {
    const token = 'bbam_expired_then_rotated_key';
    const now = Date.now();
    setRows('api_keys', [
      keyRow('old', token, {
        key_lookup: sha(token),
        expires_at: new Date(now - DAY),
        rotated_at: new Date(now - 2 * DAY),
        rotation_grace_expires_at: new Date(now + 5 * DAY),
      }),
    ]);
    expect((await call(token)).statusCode).toBe(401);
  });
});

describe('API key org', () => {
  it('acts in the key org and ignores X-Org-Id', async () => {
    const token = 'bbam_org_pinned_key_value_00001';
    setRows('organization_memberships', [
      { org_id: ORG_A, is_default: true, joined_at: new Date(0) },
      { org_id: ORG_B, is_default: false, joined_at: new Date(1000) },
    ]);
    setRows('api_keys', [keyRow('k', token, { key_lookup: sha(token), org_id: ORG_B })]);
    const res = await call(token, { 'x-org-id': ORG_A });
    expect(res.statusCode).toBe(200);
    expect(res.json().org_id).toBe(ORG_B);
  });

  it('refuses a key whose user is no longer a member of the key org', async () => {
    const token = 'bbam_org_left_key_value_000001';
    setRows('api_keys', [keyRow('k', token, { key_lookup: sha(token), org_id: ORG_B })]);
    const res = await call(token);
    expect(res.statusCode).toBe(403);
  });
});
