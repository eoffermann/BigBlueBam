import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// Org responses never include a secret from organizations.settings. GET /org
// (readable by every member, viewer and guest) and PATCH /org return the SMTP
// relay password, and any other credential-like settings value, as a
// `<key>_set` boolean. The admin SMTP form keeps working: it reads a fixed
// mask from /org/smtp-settings, and saving the other relay fields with the
// mask left in place keeps the stored password. A settings round trip through
// PATCH /org (read the redacted copy, write it back) keeps every stored
// secret.

const ORG = '77777777-7777-4777-8777-777777777777';
const RELAY_PASSWORD = 'org-relay-pass-31f9';
const WEBHOOK_SECRET = 'whsec-7c2a-not-for-members';
const MASK = '••••••••';

const { updateOrganization, store, lookup } = vi.hoisted(() => {
  const store = { settings: {} as Record<string, unknown> };
  return {
    store,
    updateOrganization: vi.fn(async (_orgId: string, data: Record<string, unknown>) => {
      if (data.settings !== undefined) store.settings = data.settings as Record<string, unknown>;
      return {
        id: '77777777-7777-4777-8777-777777777777',
        name: (data.name as string | undefined) ?? 'Org',
        slug: 'org',
        settings: store.settings,
      };
    }),
    lookup: vi.fn(async (hostname: string) => {
      if (hostname === 'smtp.org-relay.example') return [{ address: '93.184.216.34', family: 4 }];
      const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`) as Error & { code: string };
      err.code = 'ENOTFOUND';
      throw err;
    }),
  };
});

vi.mock('node:dns/promises', () => ({ default: { lookup }, lookup }));
vi.mock('../src/env.js', () => ({
  env: {
    SESSION_TTL_SECONDS: 604800,
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    NODE_ENV: 'test',
    SESSION_SECRET: 'a'.repeat(32),
    REDIS_URL: 'redis://localhost:6379',
    LOG_LEVEL: 'silent',
    COOKIE_SECURE: false,
    FRONTEND_URL: 'http://localhost',
  },
}));
vi.mock('../src/db/index.js', () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => [] }) }),
  },
  connection: { end: vi.fn() },
}));
vi.mock('../src/services/org.service.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  const row = () => ({
    id: '77777777-7777-4777-8777-777777777777',
    name: 'Org',
    slug: 'org',
    plan: 'free',
    logo_url: null,
    settings: store.settings,
  });
  return {
    ...orig,
    updateOrganization,
    invalidateOrgCache: vi.fn(),
    getOrganization: vi.fn(async () => row()),
    getOrganizationCached: vi.fn(async () => row()),
    getOrgMemberCounts: vi.fn(async () => ({ active_owner_count: 1, member_count: 4 })),
  };
});
vi.mock('../src/services/password-reset.service.js', () => ({ mintToken: vi.fn() }));
vi.mock('../src/services/role-resolver.js', () => ({
  resolveOrgUserRoles: vi.fn(),
  resolveUserOrgRole: vi.fn(),
  setUserOrgRole: vi.fn(),
}));
vi.mock('../src/lib/email-queue.js', () => ({
  sendMemberInvitationEmail: vi.fn(async () => undefined),
  sendPasswordResetEmail: vi.fn(async () => undefined),
  sendEmailVerificationEmail: vi.fn(async () => undefined),
  sendEmailChangeNoticeEmail: vi.fn(async () => undefined),
  isSmtpConfigured: vi.fn(async () => false),
}));
vi.mock('../src/services/superuser-users.service.js', () => ({
  initiateEmailChange: vi.fn(),
  findUserByEmail: vi.fn(),
}));
vi.mock('../src/services/user-deletion.service.js', () => ({
  checkAdminDeletionEligibility: vi.fn(),
  softDeleteUser: vi.fn(),
  CannotDeleteSelfError: class extends Error {},
  CannotDeleteSuperuserError: class extends Error {},
  UserNotFoundError: class extends Error {},
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: (_min: string) => async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireWebSession: async () => undefined,
}));

import orgRoutes from '../src/routes/org.routes.js';
import {
  mergeStoredOrgSecrets,
  redactOrgSettings,
  toPublicOrg,
} from '../src/lib/org-settings-secrets.js';

function storedSettings(): Record<string, unknown> {
  return {
    permissions: { members_can_create_api_keys: true, allowed_api_key_scopes: ['read'] },
    launchpad_apps: ['b3', 'banter'],
    smtp: {
      host: 'smtp.org-relay.example',
      port: 587,
      user: 'relay-user',
      password: RELAY_PASSWORD,
      from: 'mail@org.example',
      secure: false,
    },
    integrations: { outbound: { url: 'https://hooks.example/x', webhook_secret: WEBHOOK_SECRET } },
  };
}

describe('org settings secret helpers', () => {
  it('replaces every secret string with a <key>_set boolean and keeps the rest', () => {
    const out = redactOrgSettings(storedSettings()) as Record<string, any>;
    expect(JSON.stringify(out)).not.toContain(RELAY_PASSWORD);
    expect(JSON.stringify(out)).not.toContain(WEBHOOK_SECRET);
    expect(out.smtp).toEqual({
      host: 'smtp.org-relay.example',
      port: 587,
      user: 'relay-user',
      password_set: true,
      from: 'mail@org.example',
      secure: false,
    });
    expect(out.integrations.outbound).toEqual({ url: 'https://hooks.example/x', webhook_secret_set: true });
    expect(out.permissions).toEqual({ members_can_create_api_keys: true, allowed_api_key_scopes: ['read'] });
    expect(out.launchpad_apps).toEqual(['b3', 'banter']);
  });

  it('reports an empty stored secret as not set', () => {
    expect(redactOrgSettings({ smtp: { host: 'h', password: '' } })).toEqual({
      smtp: { host: 'h', password_set: false },
    });
  });

  it('leaves non-object settings and non-string flags alone', () => {
    expect(redactOrgSettings(null)).toBeNull();
    expect(redactOrgSettings({ require_token: true })).toEqual({ require_token: true });
    expect(toPublicOrg({ id: 'x', settings: null })).toEqual({ id: 'x', settings: null });
  });

  it('puts stored secrets back into a redacted copy written back whole', () => {
    const redacted = redactOrgSettings(storedSettings()) as Record<string, any>;
    redacted.launchpad_apps = ['b3'];
    const merged = mergeStoredOrgSecrets(redacted, storedSettings()) as Record<string, any>;
    expect(merged.smtp.password).toBe(RELAY_PASSWORD);
    expect(merged.smtp).not.toHaveProperty('password_set');
    expect(merged.integrations.outbound.webhook_secret).toBe(WEBHOOK_SECRET);
    expect(merged.integrations.outbound).not.toHaveProperty('webhook_secret_set');
    expect(merged.launchpad_apps).toEqual(['b3']);
  });

  it('lets a write replace, clear, or mask-keep a secret, and drop a whole sub-object', () => {
    const stored = storedSettings();
    expect(
      (mergeStoredOrgSecrets({ smtp: { host: 'h', password: 'new' } }, stored).smtp as any).password,
    ).toBe('new');
    expect((mergeStoredOrgSecrets({ smtp: { host: 'h', password: '' } }, stored).smtp as any).password).toBe('');
    expect((mergeStoredOrgSecrets({ smtp: { host: 'h', password: MASK } }, stored).smtp as any).password).toBe(
      RELAY_PASSWORD,
    );
    expect(mergeStoredOrgSecrets({ permissions: {} }, stored)).toEqual({ permissions: {} });
  });
});

describe('org routes never return a settings secret', () => {
  let app: FastifyInstance;
  const caller = { role: 'member', is_superuser: false };

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => undefined);
    app.decorate('redis', {} as never);
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = {
        id: '88888888-8888-4888-8888-888888888888',
        email: 'someone@org.example',
        org_id: ORG,
        active_org_id: ORG,
        role: caller.role,
        is_superuser: caller.is_superuser,
        api_key_scope: null,
      };
    });
    await app.register(orgRoutes);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    updateOrganization.mockClear();
    store.settings = storedSettings();
    caller.role = 'member';
    caller.is_superuser = false;
  });

  for (const role of ['guest', 'viewer', 'member', 'admin', 'owner']) {
    it(`GET /org for a ${role} carries no SMTP password or other secret`, async () => {
      caller.role = role;
      const res = await app.inject({ method: 'GET', url: '/org' });
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain(RELAY_PASSWORD);
      expect(res.body).not.toContain(WEBHOOK_SECRET);
      const data = res.json().data;
      expect(data.settings.smtp).not.toHaveProperty('password');
      expect(data.settings.smtp.password_set).toBe(true);
      expect(data.settings.smtp.host).toBe('smtp.org-relay.example');
      expect(data.settings.integrations.outbound).not.toHaveProperty('webhook_secret');
      expect(data.settings.integrations.outbound.webhook_secret_set).toBe(true);
      // The rest of the org object is unchanged.
      expect(data.settings.permissions.members_can_create_api_keys).toBe(true);
      expect(data.member_count).toBe(4);
      expect(data.active_owner_count).toBe(1);
    });
  }

  it('GET /org for a SuperUser carries no SMTP password', async () => {
    caller.role = 'member';
    caller.is_superuser = true;
    const res = await app.inject({ method: 'GET', url: '/org' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(RELAY_PASSWORD);
  });

  it('PATCH /org answers with redacted settings and keeps the stored secrets', async () => {
    caller.role = 'admin';
    // What the Settings > Permissions tab does: read GET /org, change the
    // permissions, send the whole settings object back.
    const read = (await app.inject({ method: 'GET', url: '/org' })).json().data;
    const res = await app.inject({
      method: 'PATCH',
      url: '/org',
      payload: {
        settings: {
          ...read.settings,
          permissions: { ...read.settings.permissions, members_can_create_api_keys: false },
        },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(RELAY_PASSWORD);
    expect(res.body).not.toContain(WEBHOOK_SECRET);
    expect(res.json().data.settings.smtp.password_set).toBe(true);

    expect(updateOrganization).toHaveBeenCalledTimes(1);
    const saved = updateOrganization.mock.calls[0]![1].settings as Record<string, any>;
    expect(saved.permissions.members_can_create_api_keys).toBe(false);
    expect(saved.smtp.password).toBe(RELAY_PASSWORD);
    expect(saved.smtp).not.toHaveProperty('password_set');
    expect(saved.integrations.outbound.webhook_secret).toBe(WEBHOOK_SECRET);
    expect(saved.integrations.outbound).not.toHaveProperty('webhook_secret_set');
  });

  it('PATCH /org with only a new name returns no secret', async () => {
    caller.role = 'owner';
    const res = await app.inject({ method: 'PATCH', url: '/org', payload: { name: 'Renamed' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(RELAY_PASSWORD);
    expect(res.json().data.name).toBe('Renamed');
  });

  it('the admin SMTP form saves other fields without re-entering the password, and keeps it', async () => {
    caller.role = 'admin';
    // The form loads the masked relay settings.
    const loaded = await app.inject({ method: 'GET', url: '/org/smtp-settings' });
    expect(loaded.statusCode).toBe(200);
    expect(loaded.body).not.toContain(RELAY_PASSWORD);
    const form = loaded.json().data;
    expect(form.password).toBe(MASK);

    // The admin changes the From address and saves, leaving the password field as loaded.
    const saved = await app.inject({
      method: 'PUT',
      url: '/org/smtp-settings',
      payload: { ...form, from: 'billing@org.example' },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain(RELAY_PASSWORD);
    expect(saved.json().data.password).toBe(MASK);
    expect(saved.json().data.from).toBe('billing@org.example');

    const stored = store.settings.smtp as Record<string, unknown>;
    expect(stored.password).toBe(RELAY_PASSWORD);
    expect(stored.from).toBe('billing@org.example');
    // Other settings survive the SMTP save.
    expect((store.settings.integrations as any).outbound.webhook_secret).toBe(WEBHOOK_SECRET);

    // GET /org after the save still shows only that a password is set.
    const after = await app.inject({ method: 'GET', url: '/org' });
    expect(after.body).not.toContain(RELAY_PASSWORD);
    expect(after.json().data.settings.smtp.password_set).toBe(true);
    expect(after.json().data.settings.smtp.from).toBe('billing@org.example');
  });
});
