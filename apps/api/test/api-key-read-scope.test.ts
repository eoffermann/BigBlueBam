import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { createHash } from 'node:crypto';

// A 'read' API key can only read: the auth plugin refuses any other method
// unless the route marks itself read-only, requireScope gives SuperUser keys
// no exemption, and account-security routes (email change) need a web
// session or an 'admin' key.

const { verify, initiateSpy, state } = vi.hoisted(() => ({
  verify: vi.fn(async (hash: string, token: string) => hash === `hash:${token}`),
  initiateSpy: vi.fn(async () => {}),
  state: { scope: 'read' as string | null },
}));
vi.mock('../src/services/superuser-users.service.js', () => ({
  initiateEmailChange: initiateSpy,
  findUserByEmail: vi.fn(async () => null),
}));
vi.mock('../src/lib/email-queue.js', () => ({
  sendPasswordResetEmail: vi.fn(async () => true),
  sendEmailVerificationEmail: vi.fn(async () => true),
  sendEmailChangeNoticeEmail: vi.fn(async () => true),
  isSmtpConfigured: vi.fn(() => true),
}));
vi.mock('argon2', () => ({ default: { verify, hash: vi.fn() } }));
vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: { ...m.testEnv, PUBLIC_URL: 'http://localhost' } };
});

import { resetMockDb, setRows } from './helpers/table-mock-db.js';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TOKEN = 'bbam_read_scope_key_value_00000000000';

function seedKey(scope: string, isSuperuser = false) {
  setRows('api_keys', [
    {
      apiKey: {
        id: 'k',
        user_id: 'u',
        org_id: ORG,
        key_hash: `hash:${TOKEN}`,
        key_prefix: TOKEN.slice(0, 8),
        key_lookup: createHash('sha256').update(TOKEN).digest('hex'),
        scope,
        project_ids: null,
        expires_at: null,
        rotated_at: null,
        rotation_grace_expires_at: null,
        minted_by: null,
      },
      user: {
        id: 'u',
        org_id: ORG,
        email: 'u@example.test',
        display_name: 'U',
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
}

async function buildApp(): Promise<FastifyInstance> {
  const { default: authPlugin, requireAuth, requireScope } = await import('../src/plugins/auth.js');
  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(authPlugin);
  app.get('/thing', { preHandler: [requireAuth] }, async () => ({ ok: true }));
  app.post('/thing', { preHandler: [requireAuth] }, async () => ({ ok: true }));
  app.delete('/thing', { preHandler: [requireAuth] }, async () => ({ ok: true }));
  app.post('/search', { preHandler: [requireAuth], config: { readScopeAllowed: true } }, async () => ({ ok: true }));
  app.get('/admin-thing', { preHandler: [requireAuth, requireScope('admin')] }, async () => ({ ok: true }));
  await app.ready();
  return app;
}

async function inject(method: 'GET' | 'POST' | 'DELETE', url: string) {
  const app = await buildApp();
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}` } });
  await app.close();
  return res;
}

beforeEach(() => {
  resetMockDb();
});

describe('read-scope keys in the auth plugin', () => {
  it('lets a read key read', async () => {
    seedKey('read');
    expect((await inject('GET', '/thing')).statusCode).toBe(200);
  });

  it('refuses POST and DELETE from a read key', async () => {
    seedKey('read');
    const post = await inject('POST', '/thing');
    expect(post.statusCode).toBe(403);
    expect(post.json().error.code).toBe('API_KEY_READ_ONLY');
    expect((await inject('DELETE', '/thing')).statusCode).toBe(403);
  });

  it('lets a read key use a POST route marked read-only', async () => {
    seedKey('read');
    expect((await inject('POST', '/search')).statusCode).toBe(200);
  });

  it('lets a read_write key write', async () => {
    seedKey('read_write');
    expect((await inject('POST', '/thing')).statusCode).toBe(200);
  });

  it('gives a SuperUser read key no exemption from requireScope', async () => {
    seedKey('read', true);
    expect((await inject('GET', '/admin-thing')).statusCode).toBe(403);
    expect((await inject('POST', '/thing')).statusCode).toBe(403);
  });
});

describe('email change needs a web session or an admin key', () => {
  async function changeEmail(scope: string | null) {
    state.scope = scope;
    initiateSpy.mockClear();
    setRows('users', [{ id: 'victim-user', email: 'user@corp.example', display_name: 'User' }]);
    const { default: authRoutes } = await import('../src/routes/auth.routes.js');
    const app = Fastify();
    app.decorate('redis', {} as never);
    app.decorateRequest('user', null);
    app.addHook('onRequest', async (request) => {
      (request as unknown as { user: unknown }).user = {
        id: 'victim-user',
        org_id: ORG,
        active_org_id: ORG,
        role: 'member',
        is_superuser: false,
        api_key_scope: state.scope,
      };
    });
    await app.register(authRoutes);
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/auth/me/email',
      payload: { new_email: 'someone-else@example.test' },
    });
    await app.close();
    return res;
  }

  it('refuses a read key', async () => {
    const res = await changeEmail('read');
    expect(res.statusCode).toBe(403);
    expect(initiateSpy).not.toHaveBeenCalled();
  });

  it('refuses a read_write key', async () => {
    const res = await changeEmail('read_write');
    expect(res.statusCode).toBe(403);
    expect(initiateSpy).not.toHaveBeenCalled();
  });

  it('accepts an admin key', async () => {
    const res = await changeEmail('admin');
    expect(res.statusCode).not.toBe(403);
    expect(initiateSpy).toHaveBeenCalled();
  });

  it('accepts a web session', async () => {
    const res = await changeEmail(null);
    expect(res.statusCode).not.toBe(403);
    expect(initiateSpy).toHaveBeenCalled();
  });
});
