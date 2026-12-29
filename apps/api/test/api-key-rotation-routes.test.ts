import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Rotating a user API key or a service-account key ends the predecessor at
// the end of the grace window: its expires_at becomes the grace end (or its
// own earlier expiry), so every service stops accepting it then. An expired
// key cannot be rotated back to life. Rotated keys whose grace has ended are
// deleted. Each newly minted key stores its key_lookup hash.

vi.mock('argon2', () => ({ default: { hash: vi.fn(async () => '$argon2id$x'), verify: vi.fn() } }));
vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: { ...m.testEnv, API_KEY_ROTATION_GRACE_MS: 7 * 86_400_000 } };
});

const { state } = vi.hoisted(() => ({ state: { scope: null as string | null } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any) => {
    request.user = {
      id: 'owner-user',
      org_id: 'org-a',
      active_org_id: 'org-a',
      role: 'owner',
      is_superuser: false,
      api_key_scope: state.scope,
    };
  },
  requireWebSession: async () => {},
  requireScope: (min: string) => async (request: any, reply: any) => {
    const rank: Record<string, number> = { read: 0, read_write: 1, admin: 2 };
    const s = request.user?.api_key_scope;
    if (s != null && rank[s]! < rank[min]!) return reply.status(403).send({ error: { code: 'FORBIDDEN' } });
  },
}));

import { calls, resetMockDb, setRows, writes } from './helpers/table-mock-db.js';

const DAY = 86_400_000;

async function buildApp(): Promise<FastifyInstance> {
  const { default: apiKeyRoutes } = await import('../src/routes/api-key.routes.js');
  const { default: serviceAccountRoutes } = await import('../src/routes/service-account.routes.js');
  const app = Fastify();
  app.decorate('requireCan', () => async () => undefined);
  app.decorate('redis', {} as never);
  await app.register(apiKeyRoutes);
  await app.register(serviceAccountRoutes);
  await app.ready();
  return app;
}

function existingKey(extra: Record<string, unknown> = {}) {
  return {
    id: 'key-1',
    user_id: 'owner-user',
    org_id: 'org-a',
    name: 'ci',
    key_hash: 'h',
    key_prefix: 'bbam_abc',
    key_lookup: null,
    scope: 'read_write',
    project_ids: null,
    expires_at: null,
    rotated_at: null,
    rotation_grace_expires_at: null,
    predecessor_id: null,
    minted_by: null,
    created_at: new Date(),
    last_used_at: null,
    ...extra,
  };
}

beforeEach(() => {
  resetMockDb();
  state.scope = null;
});

describe('POST /auth/api-keys/:id/rotate', () => {
  it('ends the predecessor at the grace end and stores the successor lookup', async () => {
    setRows('api_keys', [existingKey()]);
    const app = await buildApp();
    const before = Date.now();
    const res = await app.inject({ method: 'POST', url: '/auth/api-keys/key-1/rotate' });
    await app.close();
    expect(res.statusCode).toBe(201);

    const inserted = writes('insert', 'api_keys')[0]!.values as Record<string, unknown>;
    expect(inserted.key_lookup).toMatch(/^[0-9a-f]{64}$/);
    expect(inserted.key_prefix).toBe((res.json().data.key as string).slice(0, 8));

    const stamp = writes('update', 'api_keys')[0]!.set as Record<string, Date>;
    expect(stamp.rotated_at).toBeInstanceOf(Date);
    expect(stamp.expires_at.getTime()).toBe(stamp.rotation_grace_expires_at.getTime());
    expect(stamp.expires_at.getTime()).toBeGreaterThanOrEqual(before + 7 * DAY - 1000);
    // Rotated keys past their grace window are cleared out.
    expect(writes('delete', 'api_keys').length).toBe(1);
  });

  it('keeps an earlier expiry for the predecessor', async () => {
    const soon = new Date(Date.now() + DAY);
    setRows('api_keys', [existingKey({ expires_at: soon })]);
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/auth/api-keys/key-1/rotate' });
    await app.close();
    expect(res.statusCode).toBe(201);
    const stamp = writes('update', 'api_keys')[0]!.set as Record<string, Date>;
    expect(stamp.expires_at.getTime()).toBe(soon.getTime());
  });

  it('refuses to rotate an expired key', async () => {
    setRows('api_keys', [existingKey({ expires_at: new Date(Date.now() - DAY) })]);
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/auth/api-keys/key-1/rotate' });
    await app.close();
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('KEY_EXPIRED');
    expect(writes('insert', 'api_keys')).toHaveLength(0);
  });

  it('refuses to rotate a predecessor still inside its grace window', async () => {
    setRows('api_keys', [
      existingKey({
        rotated_at: new Date(Date.now() - DAY),
        rotation_grace_expires_at: new Date(Date.now() + 6 * DAY),
        expires_at: new Date(Date.now() + 6 * DAY),
      }),
    ]);
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/auth/api-keys/key-1/rotate' });
    await app.close();
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('ALREADY_ROTATED');
    expect(writes('insert', 'api_keys')).toHaveLength(0);
  });

  it('needs a web session or an admin key', async () => {
    setRows('api_keys', [existingKey()]);
    state.scope = 'read_write';
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/auth/api-keys/key-1/rotate' });
    await app.close();
    expect(res.statusCode).toBe(403);
    expect(calls.filter((c) => c.op === 'insert')).toHaveLength(0);
  });
});

describe('POST /auth/service-accounts/:id/rotate', () => {
  it('ends the predecessor at the grace end', async () => {
    setRows('users', [{ id: 'svc-1', org_id: 'org-a', kind: 'service', display_name: 'svc', created_by: 'owner-user' }]);
    // The account is still a member of the org (rotation refuses a removed one).
    setRows('organization_memberships', [{ org_id: 'org-a' }]);
    setRows('api_keys', [existingKey({ id: 'svc-key', user_id: 'svc-1', key_prefix: 'bbam_svc' })]);
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/auth/service-accounts/svc-1/rotate' });
    await app.close();
    expect(res.statusCode).toBe(201);
    const inserted = writes('insert', 'api_keys')[0]!.values as Record<string, unknown>;
    expect(inserted.key_prefix).toBe('bbam_svc');
    expect(inserted.key_lookup).toMatch(/^[0-9a-f]{64}$/);
    const stamp = writes('update', 'api_keys')[0]!.set as Record<string, Date>;
    expect(stamp.expires_at.getTime()).toBe(stamp.rotation_grace_expires_at.getTime());
  });
});

describe('POST /auth/api-keys', () => {
  it('refuses a project restriction outside the caller org', async () => {
    setRows('projects', [{ id: '11111111-1111-4111-8111-111111111111', org_id: 'org-b' }]);
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/auth/api-keys',
      payload: { name: 'k', scope: 'read', project_ids: ['11111111-1111-4111-8111-111111111111'] },
    });
    await app.close();
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('CROSS_ORG_PROJECT');
    expect(writes('insert', 'api_keys')).toHaveLength(0);
  });

  it('creates a key restricted to a project in the caller org', async () => {
    setRows('projects', [{ id: '11111111-1111-4111-8111-111111111111', org_id: 'org-a' }]);
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/auth/api-keys',
      payload: { name: 'k', scope: 'read', project_ids: ['11111111-1111-4111-8111-111111111111'] },
    });
    await app.close();
    expect(res.statusCode).toBe(201);
    const inserted = writes('insert', 'api_keys')[0]!.values as Record<string, unknown>;
    expect(inserted.project_ids).toEqual(['11111111-1111-4111-8111-111111111111']);
    expect(inserted.key_lookup).toMatch(/^[0-9a-f]{64}$/);
  });
});
