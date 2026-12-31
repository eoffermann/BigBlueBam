import { describe, it, expect, vi, afterAll, beforeEach } from 'vitest';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

// End-to-end route behaviour of email confirmation:
//  - signup mails a confirmation link; POST /auth/verify-email/:token
//    redeems it (and honours its 7-day lifetime);
//  - POST /auth/resend-verification reports the account's real state;
//  - users.email_verified describes the CURRENT address: starting an email
//    change does not clear it, and asking for the current address while a
//    change is pending cancels that change;
//  - password reset / onboarding links confirm the current address;
//  - OAuth signup trusts only an explicit provider claim;
//  - a SuperUser can confirm an address by hand (no email delivery).

const USER = '33333333-3333-4333-8333-333333333333';
const ORG = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'confirmation-token-abcdefghijklmnopqrstuvwxyz012345';

const h = vi.hoisted(() => ({
  currentUser: null as Record<string, unknown> | null,
  redisState: null as string | null,
}));

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: { ...m.testEnv, LOG_LEVEL: 'silent' } };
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
  revokeOrgMembership: vi.fn(async () => undefined),
}));
vi.mock('../src/services/priorities.service.js', () => ({
  seedDefaultPriorities: vi.fn(async () => undefined),
}));
vi.mock('../src/services/superuser-audit.service.js', () => ({
  logSuperuserAction: vi.fn(async () => undefined),
}));
vi.mock('../src/services/platform-settings.service.js', () => ({
  isPublicSignupDisabled: vi.fn(async () => false),
  getPlatformSettings: vi.fn(async () => ({})),
  updatePlatformSettings: vi.fn(async () => ({})),
}));
vi.mock('../src/lib/email-queue.js', () => ({
  sendPasswordResetEmail: vi.fn(async () => true),
  sendEmailVerificationEmail: vi.fn(async () => true),
  sendEmailChangeNoticeEmail: vi.fn(async () => true),
  sendSignupConfirmationEmail: vi.fn(async () => true),
  isSmtpConfigured: vi.fn(async () => true),
}));
vi.mock('../src/services/auth.service.js', async (importOriginal) => {
  const orig: Record<string, unknown> = await importOriginal();
  return { ...orig, register: vi.fn() };
});

import { calls, resetMockDb, setRows, setUpdateImpl, writes } from './helpers/table-mock-db.js';
import authRoutes from '../src/routes/auth.routes.js';
import emailVerifyRoutes from '../src/routes/email-verify.routes.js';
import oauthRoutes from '../src/routes/oauth.routes.js';
import superuserRoutes from '../src/routes/superuser.routes.js';
import * as authService from '../src/services/auth.service.js';
import * as emailQueue from '../src/lib/email-queue.js';
import { initiateEmailChange } from '../src/services/superuser-users.service.js';
import { consumeToken } from '../src/services/password-reset.service.js';

const app = Fastify({ logger: false });
await app.register(cookie);
app.decorateRequest('user', null);
app.decorate('redis', {
  get: vi.fn(async () => h.redisState),
  set: vi.fn(async () => 'OK'),
  del: vi.fn(async () => 1),
  incr: vi.fn(async () => 1),
} as never);
app.decorate('requireCan', () => async () => undefined);
app.addHook('onRequest', async (request) => {
  (request as unknown as { user: unknown }).user = h.currentUser;
});
await app.register(authRoutes);
await app.register(emailVerifyRoutes);
await app.register(oauthRoutes);
await app.register(superuserRoutes, { prefix: '/superuser' });
await app.ready();

afterAll(async () => {
  await app.close();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  resetMockDb();
  vi.clearAllMocks();
  h.currentUser = null;
  h.redisState = null;
});

function signedIn(extra: Record<string, unknown> = {}) {
  h.currentUser = {
    id: USER,
    email: 'person@company.example',
    display_name: 'Person',
    org_id: ORG,
    role: 'owner',
    is_superuser: false,
    ...extra,
  };
}

/** SQL text of a drizzle sql`` chunk, for asserting CASE expressions. */
function sqlText(v: unknown): string {
  const chunks = (v as { queryChunks?: unknown[] })?.queryChunks ?? [];
  return chunks
    .map((c) => {
      const val = (c as { value?: unknown }).value;
      return Array.isArray(val) ? val.join('') : typeof val === 'string' ? val : '?';
    })
    .join('');
}

describe('POST /auth/register', () => {
  it('mails the confirmation link carrying the token stored on the new account', async () => {
    vi.mocked(authService.register).mockResolvedValue({
      org: { id: ORG, name: 'Company', slug: 'company' },
      user: {
        id: USER,
        email: 'person@company.example',
        display_name: 'Person',
        org_id: ORG,
        is_superuser: false,
      },
      session: { id: 'session-1' },
      verificationToken: TOKEN,
    } as never);
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: {
        email: 'person@company.example',
        password: 'registrant-password-123',
        display_name: 'Person',
        org_name: 'Company',
      },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.user.email_verified).toBe(false);
    expect(res.json().data.verification_email_sent).toBe(true);
    expect(vi.mocked(emailQueue.sendSignupConfirmationEmail)).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'person@company.example', token: TOKEN }),
    );
  });
});

describe('POST /auth/verify-email/:token, signup confirmation', () => {
  function seedTokenOwner(extra: Record<string, unknown> = {}) {
    setRows('users', (call) =>
      call.params.includes(TOKEN)
        ? [
            {
              id: USER,
              email: 'person@company.example',
              pending_email: null,
              email_verified: false,
              email_verification_token: TOKEN,
              email_verification_sent_at: new Date(),
              ...extra,
            },
          ]
        : [],
    );
  }

  it('confirms the current address and keeps the user signed in', async () => {
    seedTokenOwner();
    const res = await app.inject({ method: 'POST', url: `/auth/verify-email/${TOKEN}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ verified: true, kind: 'signup' });
    const upd = writes('update', 'users');
    expect(upd).toHaveLength(1);
    expect(upd[0]!.set).toMatchObject({ email_verified: true });
    expect(upd[0]!.params).toContain(USER);
    expect(writes('delete', 'sessions')).toHaveLength(0);
  });

  it('refuses a link older than 7 days and changes nothing', async () => {
    seedTokenOwner({ email_verification_sent_at: new Date(Date.now() - 8 * 86_400_000) });
    const res = await app.inject({ method: 'POST', url: `/auth/verify-email/${TOKEN}` });
    expect(res.statusCode).toBe(410);
    expect(res.json().error.code).toBe('TOKEN_EXPIRED');
    expect(writes('update', 'users')).toHaveLength(0);
  });

  it('treats a token with a pending change as the change link, not a signup confirmation', async () => {
    seedTokenOwner({ pending_email: 'new@company.example', email_verified: true });
    const res = await app.inject({ method: 'POST', url: `/auth/verify-email/${TOKEN}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ kind: 'change', email: 'new@company.example' });
    expect(writes('update', 'users')[0]!.set).toMatchObject({
      email: 'new@company.example',
      email_verified: true,
    });
  });

  it('answers 404 for an unknown token', async () => {
    seedTokenOwner();
    const res = await app.inject({ method: 'POST', url: '/auth/verify-email/not-a-real-token-value' });
    expect(res.statusCode).toBe(404);
    expect(writes('update', 'users')).toHaveLength(0);
  });
});

describe('POST /auth/resend-verification', () => {
  it('requires a signed-in account', async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/resend-verification' });
    expect(res.statusCode).toBe(401);
  });

  it('mails a new link to the account address while it is unconfirmed', async () => {
    signedIn();
    setRows('users', [{ email_verified: false, pending_email: null }]);
    setUpdateImpl('users', () => [{ id: USER }]);
    const res = await app.inject({ method: 'POST', url: '/auth/resend-verification' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ already_verified: false, email_sent: true, pending_email: null });
    const token = writes('update', 'users')[0]!.set!.email_verification_token;
    expect(vi.mocked(emailQueue.sendSignupConfirmationEmail)).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'person@company.example', token }),
    );
  });

  it('reports an already confirmed address and sends nothing', async () => {
    signedIn();
    setRows('users', [{ email_verified: true, pending_email: null }]);
    const res = await app.inject({ method: 'POST', url: '/auth/resend-verification' });
    expect(res.json().data).toEqual({ already_verified: true, email_sent: false, pending_email: null });
    expect(vi.mocked(emailQueue.sendSignupConfirmationEmail)).not.toHaveBeenCalled();
    expect(writes('update', 'users')).toHaveLength(0);
  });

  it('reports a pending change instead of claiming the address is confirmed', async () => {
    signedIn();
    setRows('users', [{ email_verified: false, pending_email: 'typo@compnay.example' }]);
    const res = await app.inject({ method: 'POST', url: '/auth/resend-verification' });
    expect(res.json().data).toEqual({
      already_verified: false,
      email_sent: false,
      pending_email: 'typo@compnay.example',
    });
    expect(vi.mocked(emailQueue.sendSignupConfirmationEmail)).not.toHaveBeenCalled();
  });
});

describe('a pending email change and the current address', () => {
  it('starting a change leaves the current address confirmed', async () => {
    await initiateEmailChange(USER, 'new@company.example', TOKEN);
    const upd = writes('update', 'users');
    expect(upd).toHaveLength(1);
    expect(upd[0]!.set).toMatchObject({ pending_email: 'new@company.example' });
    expect(upd[0]!.set).not.toHaveProperty('email_verified');
  });

  it('POST /auth/me/email with the current address cancels a pending change', async () => {
    signedIn();
    setRows('users', (call) =>
      call.params.includes(USER)
        ? [
            {
              id: USER,
              email: 'person@company.example',
              display_name: 'Person',
              pending_email: 'typo@compnay.example',
            },
          ]
        : [],
    );
    setUpdateImpl('users', () => [{ id: USER }]);
    const res = await app.inject({
      method: 'POST',
      url: '/auth/me/email',
      payload: { new_email: 'Person@Company.example' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ pending_email: null, cancelled: true });
    const upd = writes('update', 'users');
    expect(upd).toHaveLength(1);
    expect(upd[0]!.set).toMatchObject({ pending_email: null, email_verification_token: null });
    expect(vi.mocked(emailQueue.sendEmailVerificationEmail)).not.toHaveBeenCalled();
  });

  it('POST /auth/me/email with the current address and nothing pending is still SAME_EMAIL', async () => {
    signedIn();
    setRows('users', (call) =>
      call.params.includes(USER)
        ? [{ id: USER, email: 'person@company.example', display_name: 'Person', pending_email: null }]
        : [],
    );
    const res = await app.inject({
      method: 'POST',
      url: '/auth/me/email',
      payload: { new_email: 'person@company.example' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('SAME_EMAIL');
    expect(writes('update', 'users')).toHaveLength(0);
  });

  it('allowed: POST /auth/me/email with a new address stages the change and mails it', async () => {
    signedIn();
    setRows('users', (call) =>
      call.params.includes(USER)
        ? [{ id: USER, email: 'person@company.example', display_name: 'Person', pending_email: null }]
        : [],
    );
    const res = await app.inject({
      method: 'POST',
      url: '/auth/me/email',
      payload: { new_email: 'new@company.example' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.pending_email).toBe('new@company.example');
    expect(writes('update', 'users')[0]!.set).not.toHaveProperty('email_verified');
  });
});

describe('password reset and onboarding links', () => {
  it('consumeToken confirms the current address and keeps a pending change token', async () => {
    setRows('password_reset_tokens', [
      {
        id: 'tok-1',
        user_id: USER,
        purpose: 'invite',
        used_at: null,
        expires_at: new Date(Date.now() + 3_600_000),
      },
    ]);
    setRows('users', [{ id: USER, email: 'person@company.example' }]);
    setUpdateImpl('password_reset_tokens', () => [{ id: 'tok-1' }]);
    await consumeToken({ token: 'raw-token', newPassword: 'new-password-123456' });
    const upd = writes('update', 'users');
    expect(upd).toHaveLength(1);
    expect(upd[0]!.set!.email_verified).toBe(true);
    expect(sqlText(upd[0]!.set!.email_verification_token)).toMatch(
      /CASE WHEN .*IS NULL THEN NULL ELSE/,
    );
  });
});

describe('OAuth signup', () => {
  function stubProvider(profile: Record<string, unknown>) {
    h.redisState = JSON.stringify({ provider: 'testprov', redirect_uri: '' });
    setRows('oauth_providers', [
      {
        id: 'p1',
        provider_name: 'testprov',
        client_id: 'cid',
        client_secret: 'secret',
        authorization_url: 'https://idp.example/authorize',
        token_url: 'https://idp.example/token',
        user_info_url: 'https://idp.example/userinfo',
        scopes: 'email',
        enabled: true,
      },
    ]);
    setRows('oauth_user_links', []);
    setRows('users', []);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => ({
        ok: true,
        json: async () =>
          String(url).includes('/token') ? { access_token: 'at' } : { id: 'ext-1', ...profile },
      })),
    );
  }

  async function callback() {
    return app.inject({
      method: 'POST',
      url: '/auth/oauth/testprov/callback',
      payload: { code: 'c', state: 's' },
    });
  }

  it('starts unconfirmed and mails a link when the provider makes no claim', async () => {
    stubProvider({ email: 'person@company.example', name: 'Person' });
    const res = await callback();
    expect(res.statusCode).toBeLessThan(300);
    const values = writes('insert', 'users')[0]!.values as Record<string, unknown>;
    expect(values.email_verified).toBe(false);
    expect(typeof values.email_verification_token).toBe('string');
    expect(vi.mocked(emailQueue.sendSignupConfirmationEmail)).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'person@company.example', token: values.email_verification_token }),
    );
  });

  it('starts unconfirmed when the claim is present but not the boolean true', async () => {
    stubProvider({ email: 'person@company.example', email_verified: 'true' });
    await callback();
    const values = writes('insert', 'users')[0]!.values as Record<string, unknown>;
    expect(values.email_verified).toBe(false);
  });

  it('allowed: an explicit email_verified claim starts confirmed with no link', async () => {
    stubProvider({ email: 'person@company.example', email_verified: true });
    await callback();
    const values = writes('insert', 'users')[0]!.values as Record<string, unknown>;
    expect(values.email_verified).toBe(true);
    expect(values.email_verification_token).toBeNull();
    expect(vi.mocked(emailQueue.sendSignupConfirmationEmail)).not.toHaveBeenCalled();
  });

  it("allowed: Google's verified_email claim counts too", async () => {
    stubProvider({ email: 'person@company.example', verified_email: true });
    await callback();
    const values = writes('insert', 'users')[0]!.values as Record<string, unknown>;
    expect(values.email_verified).toBe(true);
  });
});

describe('POST /superuser/users/:id/verify-email', () => {
  it('a SuperUser confirms the current address by hand, without touching a pending change', async () => {
    signedIn({ is_superuser: true });
    setUpdateImpl('users', () => [{ id: USER, email: 'person@company.example' }]);
    const res = await app.inject({ method: 'POST', url: `/superuser/users/${USER}/verify-email` });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ user_id: USER, email_verified: true });
    const upd = writes('update', 'users');
    expect(upd).toHaveLength(1);
    expect(upd[0]!.set!.email_verified).toBe(true);
    expect(upd[0]!.set).not.toHaveProperty('pending_email');
  });

  it('answers 404 for an unknown user', async () => {
    signedIn({ is_superuser: true });
    setUpdateImpl('users', () => []);
    const res = await app.inject({ method: 'POST', url: `/superuser/users/${USER}/verify-email` });
    expect(res.statusCode).toBe(404);
  });

  it('refuses anyone who is not a SuperUser', async () => {
    signedIn({ is_superuser: false });
    const res = await app.inject({ method: 'POST', url: `/superuser/users/${USER}/verify-email` });
    expect(res.statusCode).toBe(403);
    expect(calls.filter((c) => c.op === 'update')).toHaveLength(0);
  });
});
