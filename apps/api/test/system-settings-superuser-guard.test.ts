import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type InjectOptions,
} from 'fastify';

// Platform system settings are SuperUser-only. These tests run in the
// production posture (requireCan is a no-op, as with
// BBB_PERMISSIONS_ENFORCE=off): every route in system-settings.routes.ts
// except the unauthenticated GET /root-redirect must still refuse anyone who
// is not a SuperUser, and PUT only accepts the known, validated keys.

const { mockDb, writes, createTransport } = vi.hoisted(() => {
  const writes: string[] = [];
  function chain(result: unknown): unknown {
    const p: unknown = new Proxy(function () {}, {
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
  const mockDb = {
    select: vi.fn(() => chain([])),
    insert: vi.fn(() => {
      writes.push('insert');
      return chain([]);
    }),
    update: vi.fn(() => {
      writes.push('update');
      return chain([]);
    }),
    delete: vi.fn(() => {
      writes.push('delete');
      return chain([]);
    }),
    execute: vi.fn(async () => []),
  };
  const createTransport = vi.fn(() => ({
    verify: vi.fn(async () => true),
    sendMail: vi.fn(async () => ({ messageId: 'test-message' })),
    close: vi.fn(),
  }));
  return { mockDb, writes, createTransport };
});

vi.mock('../src/env.js', () => ({
  env: {
    SESSION_TTL_SECONDS: 604800,
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    NODE_ENV: 'test',
    SESSION_SECRET: 'a'.repeat(32),
    REDIS_URL: 'redis://localhost:6379',
    LOG_LEVEL: 'silent',
    COOKIE_SECURE: false,
    SMTP_HOST: 'relay.platform.example',
    SMTP_PORT: 587,
    SMTP_USER: 'platform-user',
    SMTP_PASS: 'platform-pass',
    EMAIL_FROM: 'noreply@platform.example',
  },
}));
vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));
vi.mock('../src/services/superuser-audit.service.js', () => ({
  logSuperuserAction: vi.fn(async () => undefined),
}));
vi.mock('../src/services/bootstrap-status.service.js', () => ({
  isBootstrapRequired: vi.fn(async () => false),
}));
vi.mock('nodemailer', () => ({ default: { createTransport } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }
  },
}));

import { PERMISSIONS_BY_ID } from '@bigbluebam/permissions';
import systemSettingsRoutes from '../src/routes/system-settings.routes.js';

type Caller = 'none' | 'viewer' | 'org-owner' | 'superuser';

const ORG = '55555555-5555-4555-8555-555555555555';

function installAuth(app: FastifyInstance) {
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (req) => {
    const request = req as unknown as Record<string, unknown> & { headers: FastifyRequest['headers'] };
    const who = request.headers['x-test-caller'] as Caller | undefined;
    const base = { org_id: ORG, active_org_id: ORG, api_key_scope: null };
    if (who === 'viewer') {
      request.user = { ...base, id: '44444444-4444-4444-8444-444444444444', role: 'viewer', is_superuser: false };
    } else if (who === 'org-owner') {
      request.user = { ...base, id: '66666666-6666-4666-8666-666666666666', role: 'owner', is_superuser: false };
    } else if (who === 'superuser') {
      request.user = { ...base, id: '77777777-7777-4777-8777-777777777777', role: 'owner', is_superuser: true };
    }
  });
}

const as = (caller: Caller) => (caller === 'none' ? {} : { 'x-test-caller': caller });

describe('system settings routes are SuperUser-only (requireCan as a no-op)', () => {
  let app: FastifyInstance;
  const routes: Array<{ method: string; url: string }> = [];

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => undefined);
    installAuth(app);
    app.addHook('onRoute', (r) => {
      const methods = Array.isArray(r.method) ? r.method : [r.method];
      for (const m of methods) if (m !== 'HEAD') routes.push({ method: m, url: r.url });
    });
    await app.register(systemSettingsRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    writes.length = 0;
    createTransport.mockClear();
  });

  const concrete = (url: string) => url.replace(/:key/g, 'smtp_host');

  it('registers the system settings routes', () => {
    const urls = routes.map((r) => `${r.method} ${r.url}`);
    expect(urls).toContain('GET /root-redirect');
    expect(urls).toContain('PUT /system-settings/:key');
    expect(urls).toContain('POST /system-settings/smtp/test');
    expect(routes.length).toBeGreaterThanOrEqual(6);
  });

  it('PUT /system-settings/smtp_host by an org viewer is refused and writes nothing', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/system-settings/smtp_host',
      headers: as('viewer'),
      payload: { value: 'mx.other.example' },
    });
    expect(res.statusCode).toBe(403);
    expect(writes).toEqual([]);
  });

  it('returns 403 to an org viewer and an org owner on every route except GET /root-redirect', async () => {
    const notBlocked: string[] = [];
    for (const caller of ['viewer', 'org-owner'] as const) {
      for (const r of routes) {
        if (r.url === '/root-redirect') continue;
        const res = await app.inject({
          method: r.method as InjectOptions['method'],
          url: concrete(r.url),
          headers: as(caller),
          payload: { value: 'mx.other.example' },
        });
        if (res.statusCode !== 403) notBlocked.push(`${caller} ${r.method} ${r.url} -> ${res.statusCode}`);
      }
    }
    expect(notBlocked).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('returns 401 to an unauthenticated caller on every route except GET /root-redirect', async () => {
    const wrong: string[] = [];
    for (const r of routes) {
      if (r.url === '/root-redirect') continue;
      const res = await app.inject({
        method: r.method as InjectOptions['method'],
        url: concrete(r.url),
        payload: {},
      });
      if (res.statusCode !== 401) wrong.push(`${r.method} ${r.url} -> ${res.statusCode}`);
    }
    expect(wrong).toEqual([]);
  });

  it('does not open an SMTP connection for a non-SuperUser SMTP test', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/system-settings/smtp/test',
      headers: as('org-owner'),
      payload: {},
    });
    expect(res.statusCode).toBe(403);
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('keeps GET /root-redirect reachable without signing in', async () => {
    const res = await app.inject({ method: 'GET', url: '/root-redirect' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ redirect: null });
  });

  it('lets a SuperUser update the platform SMTP host', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/system-settings/smtp_host',
      headers: as('superuser'),
      payload: { value: 'relay.platform.example' },
    });
    expect(res.statusCode).toBe(200);
    expect(writes).toEqual(['insert']);
  });

  it('lets a SuperUser list the settings and run the platform SMTP test', async () => {
    const list = await app.inject({ method: 'GET', url: '/system-settings', headers: as('superuser') });
    expect(list.statusCode).toBe(200);

    const test = await app.inject({
      method: 'POST',
      url: '/system-settings/smtp/test',
      headers: as('superuser'),
      payload: {},
    });
    expect(test.statusCode).toBe(200);
    expect(test.json().data.ok).toBe(true);
    expect(createTransport).toHaveBeenCalledTimes(1);
  });

  it('refuses a SuperUser write to a key that is not on the allow-list, and writes nothing', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/system-settings/not_a_real_setting',
      headers: as('superuser'),
      payload: { value: 'anything' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(writes).toEqual([]);
  });

  it('marks every system settings permission as SuperUser-only in the catalog', () => {
    for (const id of [
      'bam.system_setting.list',
      'bam.system_setting.get',
      'bam.system_setting.update',
      'bam.system_setting_smtp_test.create',
      'bam.system_setting_password_policy_preview.create',
    ]) {
      expect(PERMISSIONS_BY_ID.get(id)?.requires_superuser, id).toBe(true);
    }
  });

  it('accepts the platform calling keys the calling-settings resolver reads', async () => {
    for (const [key, value] of [
      ['calling.allow_recording', true],
      ['calling.allow_transcription', false],
      ['calling.default_office_privacy', 'org'],
    ] as const) {
      const res = await app.inject({
        method: 'PUT',
        url: `/system-settings/${key}`,
        headers: as('superuser'),
        payload: { value },
      });
      expect(res.statusCode, key).toBe(200);
    }
  });

  it('lets a SuperUser point the voice agent at its in-deployment service URL', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/system-settings/calling.voice_agent_url',
      headers: as('superuser'),
      payload: { value: 'http://voice-agent:4003' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('refuses a non-http voice agent URL', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/system-settings/calling.voice_agent_url',
      headers: as('superuser'),
      payload: { value: 'file:///etc/passwd' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('applies the public-host rule to the client-facing LiveKit host', async () => {
    const internal = await app.inject({
      method: 'PUT',
      url: '/system-settings/calling.livekit_host',
      headers: as('superuser'),
      payload: { value: 'http://minio:9000' },
    });
    expect(internal.statusCode).toBe(400);
    const pub = await app.inject({
      method: 'PUT',
      url: '/system-settings/calling.livekit_host',
      headers: as('superuser'),
      payload: { value: 'https://livekit.example.com' },
    });
    expect(pub.statusCode).toBe(200);
  });
});
