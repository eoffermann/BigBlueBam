import { describe, it, expect, vi, afterAll, beforeEach } from 'vitest';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

// First-run setup through the website (POST /auth/bootstrap) creates the
// platform SuperUser, so it must only work for the person who deployed the
// server: the request has to carry the one-time setup token configured as
// BOOTSTRAP_TOKEN (printed by the deploy script in the setup link). With no
// token configured, website setup is closed and `cli create-admin` is the
// way in.

const TOKEN = 'f3b1c9a07d5e4b2a8c6d1e0f9a8b7c6d5e4f3a2b1c0d9e8f';

const h = vi.hoisted(() => ({ env: {} as Record<string, unknown> }));

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  Object.assign(h.env, m.testEnv, { LOG_LEVEL: 'silent' });
  return { env: h.env };
});
vi.mock('argon2', () => ({
  default: { hash: vi.fn(async () => '$argon2id$stub'), verify: vi.fn(async () => true) },
  hash: vi.fn(async () => '$argon2id$stub'),
}));
vi.mock('../src/services/role-resolver.js', () => ({
  resolveUserOrgRole: vi.fn(async () => 'owner'),
  resolveMembershipRole: vi.fn(async () => 'owner'),
  setUserOrgRole: vi.fn(async () => undefined),
  resolveOrgUserRoles: vi.fn(async () => new Map()),
}));
vi.mock('../src/services/priorities.service.js', () => ({
  seedDefaultPriorities: vi.fn(async () => undefined),
}));
vi.mock('../src/services/superuser-audit.service.js', () => ({
  logSuperuserAction: vi.fn(async () => undefined),
}));
vi.mock('../src/services/platform-settings.service.js', () => ({
  isPublicSignupDisabled: vi.fn(async () => false),
}));
vi.mock('../src/lib/email-queue.js', () => ({
  sendPasswordResetEmail: vi.fn(),
  sendEmailVerificationEmail: vi.fn(),
  sendEmailChangeNoticeEmail: vi.fn(),
  sendSignupConfirmationEmail: vi.fn(async () => false),
  isSmtpConfigured: vi.fn(async () => false),
}));
vi.mock('../src/services/auth.service.js', async (importOriginal) => {
  const orig: Record<string, unknown> = await importOriginal();
  return {
    ...orig,
    // Fresh deployment: no real SuperUser exists yet.
    countRealSuperusers: vi.fn(async () => 0),
    bootstrap: vi.fn(async (data: { email: string; display_name: string; org_name: string }) => ({
      org: { id: 'org-1', name: data.org_name, slug: 'first-org' },
      user: {
        id: 'user-1',
        email: data.email,
        display_name: data.display_name,
        org_id: 'org-1',
        is_superuser: true,
      },
      session: { id: 'session-1' },
    })),
  };
});

import { createHash } from 'node:crypto';
import authRoutes from '../src/routes/auth.routes.js';
import * as authService from '../src/services/auth.service.js';
import {
  checkBootstrapSetupToken,
  normalizeConfiguredSetupToken,
} from '../src/lib/bootstrap-token.js';
import { resetMockDb, setRows, writes } from './helpers/table-mock-db.js';

const app = Fastify({ logger: false });
await app.register(cookie);
app.decorateRequest('user', null);
app.decorate('redis', { get: vi.fn(), set: vi.fn(), del: vi.fn(), incr: vi.fn() } as never);
await app.register(authRoutes);
await app.ready();

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  resetMockDb();
  vi.mocked(authService.bootstrap).mockClear();
  delete h.env.BOOTSTRAP_TOKEN;
});

const body = (extra: Record<string, unknown> = {}) => ({
  email: 'owner@company.example',
  password: 'first-owner-password-123',
  display_name: 'Owner',
  org_name: 'Company',
  ...extra,
});

describe('POST /auth/bootstrap setup token', () => {
  it('refuses a remote caller with no setup token when none is configured', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/bootstrap',
      remoteAddress: '203.0.113.50',
      payload: body(),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('BOOTSTRAP_NOT_ENABLED');
    expect(vi.mocked(authService.bootstrap)).not.toHaveBeenCalled();
  });

  it('refuses a caller that does not present the configured token', async () => {
    h.env.BOOTSTRAP_TOKEN = TOKEN;
    const res = await app.inject({
      method: 'POST',
      url: '/auth/bootstrap',
      remoteAddress: '203.0.113.50',
      payload: body(),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('INVALID_SETUP_TOKEN');
    expect(vi.mocked(authService.bootstrap)).not.toHaveBeenCalled();
  });

  it('refuses a wrong token', async () => {
    h.env.BOOTSTRAP_TOKEN = TOKEN;
    const res = await app.inject({
      method: 'POST',
      url: '/auth/bootstrap',
      payload: body({ setup_token: `${TOKEN.slice(0, -1)}0` }),
    });
    expect(res.statusCode).toBe(403);
    expect(vi.mocked(authService.bootstrap)).not.toHaveBeenCalled();
  });

  it('creates the first SuperUser for the operator holding the setup link', async () => {
    h.env.BOOTSTRAP_TOKEN = TOKEN;
    const res = await app.inject({
      method: 'POST',
      url: '/auth/bootstrap',
      remoteAddress: '203.0.113.50',
      payload: body({ setup_token: TOKEN }),
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.user.is_superuser).toBe(true);
    expect(vi.mocked(authService.bootstrap)).toHaveBeenCalledTimes(1);
  });
});

describe('the setup token works once', () => {
  const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

  it('records the token as used after it creates the first SuperUser', async () => {
    h.env.BOOTSTRAP_TOKEN = TOKEN;
    const res = await app.inject({
      method: 'POST',
      url: '/auth/bootstrap',
      payload: body({ setup_token: TOKEN }),
    });
    expect(res.statusCode).toBe(201);
    const rec = writes('insert', 'system_settings');
    expect(rec).toHaveLength(1);
    const values = rec[0]!.values as { key: string; value: { token_sha256: string } };
    expect(values.key).toBe('bootstrap.setup_token_spent');
    expect(values.value.token_sha256).toBe(sha256(TOKEN));
    expect(JSON.stringify(values)).not.toContain(TOKEN);
  });

  it('refuses a token that has already created a SuperUser', async () => {
    h.env.BOOTSTRAP_TOKEN = TOKEN;
    setRows('system_settings', [{ value: { token_sha256: sha256(TOKEN) } }]);
    const res = await app.inject({
      method: 'POST',
      url: '/auth/bootstrap',
      payload: body({ setup_token: TOKEN }),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('SETUP_TOKEN_USED');
    expect(vi.mocked(authService.bootstrap)).not.toHaveBeenCalled();
  });

  it('allowed: a newly configured token works after an earlier one was used', async () => {
    const NEW_TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef';
    h.env.BOOTSTRAP_TOKEN = NEW_TOKEN;
    setRows('system_settings', [{ value: { token_sha256: sha256(TOKEN) } }]);
    const res = await app.inject({
      method: 'POST',
      url: '/auth/bootstrap',
      payload: body({ setup_token: NEW_TOKEN }),
    });
    expect(res.statusCode).toBe(201);
  });
});

describe('configured token whitespace', () => {
  it('normalizeConfiguredSetupToken trims and treats empty as unset', () => {
    expect(normalizeConfiguredSetupToken(`${TOKEN}\n`)).toBe(TOKEN);
    expect(normalizeConfiguredSetupToken(`  ${TOKEN} `)).toBe(TOKEN);
    expect(normalizeConfiguredSetupToken('   ')).toBeUndefined();
    expect(normalizeConfiguredSetupToken(undefined)).toBeUndefined();
  });

  it('a configured value with a trailing newline still matches the link token', () => {
    expect(checkBootstrapSetupToken(`${TOKEN}\n`, TOKEN)).toBe('ok');
  });
});

describe('checkBootstrapSetupToken', () => {
  it('distinguishes not configured, mismatch and ok', () => {
    expect(checkBootstrapSetupToken(undefined, TOKEN)).toBe('not_configured');
    expect(checkBootstrapSetupToken(TOKEN, undefined)).toBe('mismatch');
    expect(checkBootstrapSetupToken(TOKEN, '')).toBe('mismatch');
    expect(checkBootstrapSetupToken(TOKEN, 'short')).toBe('mismatch');
    expect(checkBootstrapSetupToken(TOKEN, TOKEN)).toBe('ok');
    expect(checkBootstrapSetupToken(TOKEN, ` ${TOKEN} `)).toBe('ok');
  });
});
