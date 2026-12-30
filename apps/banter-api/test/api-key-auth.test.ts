import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { createHash } from 'node:crypto';

// banter-api applies the shared API key rules (@bigbluebam/shared): every
// service-account key authenticates however many share the 'bbam_svc'
// prefix, a key acts in the org it was minted for (X-Org-Id cannot move
// it), and a 'read' key cannot write.

const { verify, state } = vi.hoisted(() => ({
  verify: vi.fn(async (hash: string, token: string) => hash === `hash:${token}`),
  state: { tables: {} as Record<string, unknown[]> },
}));
vi.mock('argon2', () => ({ default: { verify, hash: vi.fn() }, verify, hash: vi.fn() }));

vi.mock('../src/db/index.js', async () => {
  const { getTableName } = await import('drizzle-orm');
  function chain(op: 'select' | 'update') {
    let table = '';
    const c: Record<string, unknown> = {};
    for (const m of ['innerJoin', 'leftJoin', 'where', 'orderBy', 'limit', 'set']) c[m] = () => c;
    c.from = (t: unknown) => {
      try {
        table = getTableName(t as never);
      } catch {
        table = '';
      }
      return c;
    };
    c.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve(op === 'select' ? (state.tables[table] ?? []) : []).then(res, rej);
    c.catch = () => c;
    return c;
  }
  return {
    db: { select: () => chain('select'), update: () => chain('update'), execute: async () => [] },
    connection: { end: vi.fn() },
  };
});

import authPlugin from '../src/plugins/auth.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function svcUser(n: number) {
  return {
    id: `0000000${n}-0000-4000-8000-000000000000`,
    org_id: n % 2 === 0 ? ORG_A : ORG_B,
    email: `svc${n}@system.local`,
    display_name: `svc:${n}`,
    avatar_url: null,
    timezone: 'UTC',
    is_active: true,
    is_superuser: false,
  };
}

const SVC_KEYS = [1, 2, 3, 4, 5].map((n) => ({
  token: `bbam_svc_token-number-${n}`,
  apiKey: {
    id: `k${n}`,
    key_prefix: 'bbam_svc',
    key_lookup: null,
    key_hash: `hash:bbam_svc_token-number-${n}`,
    scope: 'read_write',
    project_ids: null,
    expires_at: null,
    rotated_at: null,
    rotation_grace_expires_at: null,
    org_id: n % 2 === 0 ? ORG_A : ORG_B,
  },
  user: svcUser(n),
}));

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(cookie, { secret: 'a'.repeat(32) });
  await app.register(authPlugin);
  app.get('/whoami', async (request) => ({ user: (request as { user?: unknown }).user ?? null }));
  app.post('/messages', async () => ({ ok: true }));
  await app.ready();
  return app;
}

beforeEach(() => {
  state.tables = {};
  verify.mockClear();
});

describe('banter-api API key verification', () => {
  it('authenticates every service account when five bbam_svc keys exist', async () => {
    state.tables.api_keys = SVC_KEYS.map(({ apiKey, user }) => ({ apiKey, user }));
    const app = await buildApp();
    const authenticated: string[] = [];
    for (const k of SVC_KEYS) {
      state.tables.organization_memberships = [
        { org_id: k.user.org_id, is_default: true, joined_at: new Date('2026-01-01'), role: 'member' },
      ];
      const res = await app.inject({ method: 'GET', url: '/whoami', headers: { authorization: `Bearer ${k.token}` } });
      const user = JSON.parse(res.body).user;
      if (user?.id === k.user.id) authenticated.push(k.user.id);
    }
    expect(authenticated).toHaveLength(SVC_KEYS.length);
    await app.close();
  });

  it('keeps a key minted for org A in org A even when X-Org-Id names another org', async () => {
    const token = 'bbam_abcdefghijk';
    state.tables.api_keys = [
      {
        apiKey: {
          id: 'kh',
          key_prefix: 'bbam_abc',
          key_lookup: createHash('sha256').update(token).digest('hex'),
          key_hash: `hash:${token}`,
          scope: 'read_write',
          project_ids: null,
          expires_at: null,
          rotated_at: null,
          rotation_grace_expires_at: null,
          org_id: ORG_A,
        },
        user: { ...svcUser(2), email: 'human@a.example', display_name: 'Human' },
      },
    ];
    state.tables.organization_memberships = [
      { org_id: ORG_A, is_default: true, joined_at: new Date('2026-01-01'), role: 'member' },
      { org_id: ORG_B, is_default: false, joined_at: new Date('2026-02-01'), role: 'admin' },
    ];
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/whoami',
      headers: { authorization: `Bearer ${token}`, 'x-org-id': ORG_B },
    });
    const user = JSON.parse(res.body).user;
    expect(user).not.toBeNull();
    expect(user.org_id).toBe(ORG_A);
    await app.close();
  });

  it('refuses writes from a read key and allows reads', async () => {
    const token = 'bbam_read_only_banter_key_value';
    state.tables.api_keys = [
      {
        apiKey: { ...SVC_KEYS[1]!.apiKey, id: 'kr', key_prefix: token.slice(0, 8), key_hash: `hash:${token}`, scope: 'read', org_id: ORG_A },
        user: svcUser(2),
      },
    ];
    state.tables.organization_memberships = [
      { org_id: ORG_A, is_default: true, joined_at: new Date('2026-01-01'), role: 'member' },
    ];
    const app = await buildApp();
    const get = await app.inject({ method: 'GET', url: '/whoami', headers: { authorization: `Bearer ${token}` } });
    expect(JSON.parse(get.body).user?.id).toBe(svcUser(2).id);
    const post = await app.inject({ method: 'POST', url: '/messages', headers: { authorization: `Bearer ${token}` } });
    expect(post.statusCode).toBe(403);
    await app.close();
  });
});
