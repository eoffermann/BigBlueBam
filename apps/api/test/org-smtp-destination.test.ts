import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// An org SMTP relay override must point at a public mail host on a mail port
// (25, 465, 587, 2465, 2525 or 2587). Saving refuses loopback, private,
// link-local and container-internal destinations, and the relay test only
// connects to the address it checked. The test reports a generic failure
// category and never echoes what the remote server sent. The org relay only
// ever authenticates with the org's own credentials, never with the platform
// relay's. Only an org admin or owner (or a SuperUser) can read or change the
// relay, or change the org settings.

const ORG = '77777777-7777-4777-8777-777777777777';
const GREETING = 'unexpected-greeting-text-1234';

const { updateOrganization, orgSettings, lookup, createTransport, transportBehaviour } = vi.hoisted(() => {
  const transportBehaviour = { verify: 'ok' as 'ok' | 'greeting-error' };
  return {
    updateOrganization: vi.fn(async (_orgId: string, data: Record<string, unknown>) => ({
      id: '77777777-7777-4777-8777-777777777777',
      name: 'Org',
      settings: data.settings ?? {},
    })),
    orgSettings: { current: {} as Record<string, unknown> },
    // Hostname -> addresses. Anything not listed fails to resolve.
    lookup: vi.fn(async (hostname: string) => {
      const table: Record<string, string[]> = {
        'smtp.org-relay.example': ['93.184.216.34'],
        'relay.points-inside.example': ['10.0.0.7'],
        'relay.mixed.example': ['93.184.216.34', '192.168.1.20'],
        'smtp.dual-stack.example': ['2a00:1450:4001:80b::200e', '142.250.102.108'],
      };
      const addrs = table[hostname];
      if (!addrs) {
        const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`) as Error & { code: string };
        err.code = 'ENOTFOUND';
        throw err;
      }
      return addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    }),
    transportBehaviour,
    createTransport: vi.fn((_opts: Record<string, unknown>) => ({
      verify: vi.fn(async () => {
        if (transportBehaviour.verify === 'greeting-error') {
          const err = new Error(`Invalid greeting. response=${GREETING}: ${GREETING}`) as Error & {
            code: string;
            response: string;
          };
          err.code = 'EPROTOCOL';
          err.response = GREETING;
          throw err;
        }
        return true;
      }),
      sendMail: vi.fn(async () => ({ messageId: 'test-message' })),
      close: vi.fn(),
    })),
  };
});

vi.mock('node:dns/promises', () => ({ default: { lookup }, lookup }));
vi.mock('nodemailer', () => ({ default: { createTransport } }));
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
    SMTP_HOST: 'relay.platform.example',
    SMTP_PORT: 587,
    SMTP_USER: 'platform-user',
    SMTP_PASS: 'platform-pass',
    EMAIL_FROM: 'noreply@platform.example',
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
  return {
    ...orig,
    updateOrganization,
    invalidateOrgCache: vi.fn(),
    getOrganization: vi.fn(async () => ({ id: ORG, settings: orgSettings.current })),
    getOrganizationCached: vi.fn(async () => ({ id: ORG, settings: orgSettings.current })),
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

const relay = (host: string, port: number, extra: Record<string, unknown> = {}) => ({
  host,
  port,
  user: '',
  password: '',
  from: 'mail@org.example',
  secure: false,
  ...extra,
});

const caller = { role: 'owner', is_superuser: false };

describe('org SMTP relay destination and credentials', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => undefined);
    app.decorate('redis', {} as never);
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = {
        id: '88888888-8888-4888-8888-888888888888',
        email: 'owner@org.example',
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
    createTransport.mockClear();
    transportBehaviour.verify = 'ok';
    orgSettings.current = {};
    caller.role = 'owner';
    caller.is_superuser = false;
  });

  describe('org admin or owner only', () => {
    const routes = [
      { method: 'GET' as const, url: '/org/smtp-settings' },
      { method: 'PUT' as const, url: '/org/smtp-settings', payload: relay('smtp.org-relay.example', 587) },
      { method: 'DELETE' as const, url: '/org/smtp-settings' },
      { method: 'POST' as const, url: '/org/smtp-settings/test', payload: {} },
      { method: 'PATCH' as const, url: '/org', payload: { name: 'Renamed' } },
    ];

    for (const role of ['member', 'viewer', 'guest']) {
      for (const r of routes) {
        it(`answers 403 to a ${role} on ${r.method} ${r.url} and changes nothing`, async () => {
          caller.role = role;
          orgSettings.current = { smtp: relay('smtp.org-relay.example', 587, { password: 'org-pass' }) };
          const res = await app.inject({ method: r.method, url: r.url, payload: r.payload });
          expect(res.statusCode).toBe(403);
          expect(res.json().error.code).toBe('FORBIDDEN');
          expect(res.body).not.toContain('smtp.org-relay.example');
          expect(updateOrganization).not.toHaveBeenCalled();
          expect(createTransport).not.toHaveBeenCalled();
        });
      }
    }

    for (const role of ['admin', 'owner']) {
      it(`lets an org ${role} read the relay settings`, async () => {
        caller.role = role;
        orgSettings.current = { smtp: relay('smtp.org-relay.example', 587) };
        const res = await app.inject({ method: 'GET', url: '/org/smtp-settings' });
        expect(res.statusCode).toBe(200);
        expect(res.json().data.host).toBe('smtp.org-relay.example');
      });
    }

    it('lets a SuperUser change the relay of an org where they hold a lesser role', async () => {
      caller.role = 'member';
      caller.is_superuser = true;
      const res = await app.inject({
        method: 'PUT',
        url: '/org/smtp-settings',
        payload: relay('smtp.org-relay.example', 587),
      });
      expect(res.statusCode).toBe(200);
      expect(updateOrganization).toHaveBeenCalledTimes(1);
    });
  });

  describe('PUT /org/smtp-settings', () => {
    it.each([
      ['a container service name on the postgres port', 'postgres', 5432],
      ['a container service name on a mail port', 'postgres', 587],
      ['localhost', 'localhost', 587],
      ['an IPv4 loopback address', '127.0.0.1', 587],
      ['a private IPv4 address', '10.1.2.3', 587],
      ['a link-local address', '169.254.169.254', 25],
      ['an IPv6 loopback address', '::1', 587],
      ['an uncompressed IPv6 loopback address', '0:0:0:0:0:0:0:1', 587],
      ['an uncompressed IPv4-mapped private address', '0:0:0:0:0:ffff:a00:7', 25],
      ['an .internal name', 'mail.corp.internal', 587],
      ['a public host on a non-mail port', 'smtp.org-relay.example', 6379],
      ['a hostname that resolves to a private address', 'relay.points-inside.example', 587],
      ['a hostname with any private address among its records', 'relay.mixed.example', 587],
    ])('refuses %s', async (_label, host, port) => {
      const res = await app.inject({ method: 'PUT', url: '/org/smtp-settings', payload: relay(host, port) });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      expect(updateOrganization).not.toHaveBeenCalled();
    });

    it.each([25, 465, 587, 2465, 2525, 2587])('saves a public relay host on mail port %i', async (port) => {
      const res = await app.inject({
        method: 'PUT',
        url: '/org/smtp-settings',
        payload: relay('smtp.org-relay.example', port, { user: 'org-user', password: 'org-pass' }),
      });
      expect(res.statusCode).toBe(200);
      expect(updateOrganization).toHaveBeenCalledTimes(1);
      expect(res.json().data.host).toBe('smtp.org-relay.example');
    });

    it('saves a relay hostname that does not resolve yet (checked again when used)', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/org/smtp-settings',
        payload: relay('smtp.not-yet-live.example', 587),
      });
      expect(res.statusCode).toBe(200);
      expect(updateOrganization).toHaveBeenCalledTimes(1);
    });
  });

  describe('POST /org/smtp-settings/test', () => {
    it('refuses a non-mail destination and returns only a failure category', async () => {
      orgSettings.current = { smtp: relay('127.0.0.1', 22) };
      const res = await app.inject({ method: 'POST', url: '/org/smtp-settings/test', payload: {} });
      expect(res.json().data).toMatchObject({ ok: false, error_code: 'destination' });
      expect(createTransport).not.toHaveBeenCalled();
    });

    it('does not connect when the stored relay name does not resolve', async () => {
      orgSettings.current = { smtp: relay('smtp.not-yet-live.example', 587) };
      const res = await app.inject({ method: 'POST', url: '/org/smtp-settings/test', payload: {} });
      expect(res.json().data).toMatchObject({ ok: false, error_code: 'dns' });
      expect(createTransport).not.toHaveBeenCalled();
    });

    it('connects to the IPv4 record of a dual-stack relay that answers AAAA first', async () => {
      orgSettings.current = { smtp: relay('smtp.dual-stack.example', 587) };
      const res = await app.inject({ method: 'POST', url: '/org/smtp-settings/test', payload: {} });
      expect(res.json().data.ok).toBe(true);
      const opts = createTransport.mock.calls[0]![0] as Record<string, unknown>;
      expect(opts.host).toBe('142.250.102.108');
      expect((opts.tls as Record<string, unknown>).servername).toBe('smtp.dual-stack.example');
    });

    it('does not connect when a stored hostname now resolves to a private address', async () => {
      orgSettings.current = { smtp: relay('relay.points-inside.example', 587) };
      const res = await app.inject({ method: 'POST', url: '/org/smtp-settings/test', payload: {} });
      expect(res.json().data.ok).toBe(false);
      expect(createTransport).not.toHaveBeenCalled();
    });

    it('reports a generic failure category instead of the remote server text', async () => {
      orgSettings.current = { smtp: relay('smtp.org-relay.example', 587) };
      transportBehaviour.verify = 'greeting-error';
      const res = await app.inject({ method: 'POST', url: '/org/smtp-settings/test', payload: {} });
      expect(res.statusCode).toBe(200);
      const data = res.json().data;
      expect(data.ok).toBe(false);
      expect(typeof data.error).toBe('string');
      expect(res.body).not.toContain(GREETING);
      expect(res.body).not.toContain('Invalid greeting');
    });

    it('authenticates to the org relay with no credentials when the org set none', async () => {
      orgSettings.current = { smtp: relay('smtp.org-relay.example', 587) };
      const res = await app.inject({ method: 'POST', url: '/org/smtp-settings/test', payload: {} });
      expect(res.json().data.ok).toBe(true);
      expect(createTransport).toHaveBeenCalledTimes(1);
      const opts = createTransport.mock.calls[0]![0] as Record<string, unknown>;
      expect(opts.auth).toBeUndefined();
      expect(JSON.stringify(opts)).not.toContain('platform-user');
      expect(JSON.stringify(opts)).not.toContain('platform-pass');
    });

    it('connects to the checked address and verifies TLS against the relay hostname', async () => {
      orgSettings.current = {
        smtp: relay('smtp.org-relay.example', 587, { user: 'org-user', password: 'org-pass' }),
      };
      const res = await app.inject({ method: 'POST', url: '/org/smtp-settings/test', payload: {} });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.ok).toBe(true);
      const opts = createTransport.mock.calls[0]![0] as Record<string, unknown>;
      expect(opts.host).toBe('93.184.216.34');
      expect((opts.tls as Record<string, unknown>).servername).toBe('smtp.org-relay.example');
      expect(opts.auth).toEqual({ user: 'org-user', pass: 'org-pass' });
      expect(res.json().data.resolved.host).toBe('smtp.org-relay.example');
    });

    it('still tests the platform relay with its own credentials when the org has no override', async () => {
      orgSettings.current = {};
      const res = await app.inject({ method: 'POST', url: '/org/smtp-settings/test', payload: {} });
      expect(res.json().data.ok).toBe(true);
      const opts = createTransport.mock.calls[0]![0] as Record<string, unknown>;
      expect(opts.host).toBe('relay.platform.example');
      expect(opts.auth).toEqual({ user: 'platform-user', pass: 'platform-pass' });
      expect(res.json().data.resolved.layer).toBe('env');
    });
  });

  describe('PATCH /org', () => {
    it('keeps the stored SMTP override; only the SMTP routes change it', async () => {
      const stored = relay('smtp.org-relay.example', 587, { password: 'org-pass' });
      orgSettings.current = { smtp: stored, permissions: { members_can_invite_members: false } };
      const res = await app.inject({
        method: 'PATCH',
        url: '/org',
        payload: {
          settings: {
            smtp: relay('postgres', 5432),
            permissions: { members_can_invite_members: true },
          },
        },
      });
      expect(res.statusCode).toBe(200);
      const written = updateOrganization.mock.calls[0]![1] as { settings: Record<string, unknown> };
      expect(written.settings.smtp).toEqual(stored);
      expect(written.settings.permissions).toEqual({ members_can_invite_members: true });
    });

    it('does not add an SMTP override when the org had none', async () => {
      orgSettings.current = {};
      await app.inject({
        method: 'PATCH',
        url: '/org',
        payload: { settings: { smtp: relay('postgres', 5432), theme: 'dark' } },
      });
      const written = updateOrganization.mock.calls[0]![1] as { settings: Record<string, unknown> };
      expect(written.settings).toEqual({ theme: 'dark' });
    });
  });
});
