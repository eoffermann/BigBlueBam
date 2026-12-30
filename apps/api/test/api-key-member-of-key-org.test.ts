import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

// An API key pinned to an org authenticates only while its user is a
// member of that org. After the user is removed from the key's org the key
// is refused, even when the user still belongs to another org. A user with
// no membership at all is refused too: users.org_id (the home org) is not
// membership.

const { mockDb, state } = vi.hoisted(() => {
  const state: { selectCall: number; candidates: unknown[]; memberships: unknown[] } = {
    selectCall: 0,
    candidates: [],
    memberships: [],
  };
  function chain(result: unknown): any {
    const p: any = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            Promise.resolve(result).then(res, rej);
        }
        return () => p;
      },
      apply() {
        return p;
      },
    });
    return p;
  }
  const mockDb: any = {
    select: vi.fn(() => {
      const n = state.selectCall++;
      if (n === 0) return chain(state.candidates);
      return chain(state.memberships);
    }),
    update: vi.fn(() => chain([])),
    insert: vi.fn(() => chain([])),
    delete: vi.fn(() => chain([])),
    execute: vi.fn(async () => []),
  };
  return { mockDb, state };
});

vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));
vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', SESSION_SECRET: 'a'.repeat(32), SESSION_TTL_SECONDS: 604800 },
}));
vi.mock('argon2', () => ({ default: { verify: vi.fn(async () => true), hash: vi.fn() } }));
vi.mock('../src/services/role-resolver.js', () => ({
  resolveUserOrgRoles: vi.fn(
    async () =>
      new Map([
        ['org-a', 'member'],
        ['org-b', 'owner'],
      ]),
  ),
}));

import authPlugin, { requireAuth } from '../src/plugins/auth.js';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(authPlugin);
  app.get('/probe', { preHandler: [requireAuth] }, async (req) => ({
    org_id: req.user?.org_id,
    role: req.user?.role,
  }));
  await app.ready();
  return app;
}

const KEY_CANDIDATE = {
  apiKey: {
    id: 'contractor-key',
    key_hash: '$argon2id$x',
    key_prefix: 'bbam_abc',
    org_id: 'org-a',
    scope: 'read_write',
    expires_at: null,
    rotated_at: null,
    rotation_grace_expires_at: null,
  },
  user: {
    id: 'contractor',
    org_id: 'org-a',
    email: 'c@contractor.example',
    display_name: 'Contractor',
    avatar_url: null,
    timezone: 'UTC',
    is_active: true,
    is_superuser: false,
    kind: 'human',
  },
};

async function probe() {
  const app = await buildApp();
  const res = await app.inject({
    method: 'GET',
    url: '/probe',
    headers: { authorization: 'Bearer bbam_abcdefghijklmnop' },
  });
  await app.close();
  return res;
}

beforeEach(() => {
  state.selectCall = 0;
  state.candidates = [KEY_CANDIDATE];
});

describe('API key of a user removed from the key org', () => {
  it('is refused when the user now belongs only to another org', async () => {
    state.memberships = [{ org_id: 'org-b', is_default: true, joined_at: new Date(0) }];
    const res = await probe();
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain('"org_id":"org-a"');
  });

  it('is refused when the user has no membership left, even with users.org_id set', async () => {
    state.memberships = [];
    const res = await probe();
    expect(res.statusCode).toBe(403);
  });

  it('keeps working for a current member of the key org, with their role there', async () => {
    state.memberships = [
      { org_id: 'org-b', is_default: true, joined_at: new Date(0) },
      { org_id: 'org-a', is_default: false, joined_at: new Date(1) },
    ];
    const res = await probe();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ org_id: 'org-a', role: 'member' });
  });
});
