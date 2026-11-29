import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// #449: every response that carries an organization row or its settings must
// strip the stored SMTP relay password (and any other settings secret). The
// routes run for real here against an in-memory org row:
//   GET /org, PATCH /org                       (any member / admin)
//   GET, POST, PATCH /v1/platform/orgs[/:id]   (SuperUser)
//   GET /superuser/organizations/:id           (SuperUser)
// and the admin SMTP form keeps its masked view and its "keep the password"
// semantics, including through a GET /org -> PATCH /org round trip.

const SECRET = 'coconut-radio-42';
const OAUTH_SECRET = 'professor-radio-key';

type Row = {
  id: string;
  name: string;
  slug: string;
  plan: string;
  logo_url: string | null;
  settings: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
};

const { store, audit } = vi.hoisted(() => ({
  store: { row: null as Row | null },
  audit: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', SESSION_TTL_SECONDS: 604800, LOG_LEVEL: 'silent', SMTP_HOST: undefined },
}));

vi.mock('../src/db/index.js', () => {
  // A chain where every builder method returns the chain. Awaiting it (or a
  // terminal .limit/.returning/.for) yields the result picked by `resolve`.
  const chain = (resolve: () => unknown) => {
    const c: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'innerJoin', 'leftJoin', 'orderBy', 'groupBy', 'offset', 'values', 'set']) {
      c[m] = () => c;
    }
    c.limit = () => c;
    c.for = async () => resolve();
    c.returning = async () => resolve();
    // biome-ignore lint/suspicious/noThenProperty: the fake must be awaitable like a Drizzle query builder.
    c.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
      Promise.resolve(resolve()).then(ok, bad);
    return c;
  };
  const rowCopy = () => (store.row ? [structuredClone(store.row)] : []);
  const db = {
    select: (shape?: Record<string, unknown>) =>
      chain(() => {
        if (!shape) return rowCopy();
        if ('org' in shape) return store.row ? [{ org: structuredClone(store.row), member_count: 3 }] : [];
        if ('member_count' in shape) return [{ active_owner_count: 1, member_count: 3 }];
        if ('count' in shape) return [{ count: 3 }];
        if ('settings' in shape && 'updated_at' in shape) return rowCopy();
        return [];
      }),
    insert: () => {
      // Every inserted row (the platform route's superuser_audit_log write
      // included) is captured so the audit row can be checked for secrets.
      const c = chain(rowCopy);
      c.values = (v: Record<string, unknown>) => {
        audit.push(v);
        return c;
      };
      return c;
    },
    update: () => {
      let values: Record<string, unknown> = {};
      const c = chain(() => {
        if (!store.row) return [];
        store.row = { ...store.row, ...values } as Row;
        return [structuredClone(store.row)];
      });
      c.set = (v: Record<string, unknown>) => {
        values = v;
        return c;
      };
      return c;
    },
    transaction: async <T>(cb: (tx: unknown) => Promise<T>): Promise<T> => cb(db),
  };
  return { db, connection: { end: vi.fn() } };
});
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => {},
  requireScope: () => async () => {},
}));
vi.mock('../src/services/superuser-audit.service.js', () => ({
  logSuperuserAction: vi.fn(async (entry: Record<string, unknown>) => {
    audit.push(entry);
  }),
}));
vi.mock('../src/services/priorities.service.js', () => ({ seedDefaultPriorities: vi.fn() }));
vi.mock('../src/services/session.service.js', () => ({ setActiveOrgId: vi.fn(), clearActiveOrgId: vi.fn() }));

import orgRoutes from '../src/routes/org.routes.js';
import platformRoutes from '../src/routes/platform.routes.js';
import superuserRoutes from '../src/routes/superuser.routes.js';
import { SECRET_MASK } from '@bigbluebam/shared';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const SMTP = {
  host: 'smtp.gilligantravel.example',
  port: 587,
  user: 'skipper',
  password: SECRET,
  from: 'ops@gilligantravel.example',
  secure: false,
};

// Callers, chosen per request with the x-test-caller header.
const CALLERS = {
  member: { id: 'u-gilligan', org_id: ORG_ID, role: 'member', is_superuser: false, api_key_scope: null },
  'read-key': { id: 'u-maryann', org_id: ORG_ID, role: 'member', is_superuser: false, api_key_scope: 'read' },
  admin: { id: 'u-skipper', org_id: ORG_ID, role: 'admin', is_superuser: false, api_key_scope: null },
  superuser: { id: 'u-howell', org_id: ORG_ID, role: 'owner', is_superuser: true, api_key_scope: null },
} as const;
type Caller = keyof typeof CALLERS;

function expectNoSecret(body: unknown) {
  const text = JSON.stringify(body);
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain(OAUTH_SECRET);
}

describe('organization rows never carry settings secrets (#449)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorate('redis', {
      del: async () => 1,
      get: async () => null,
      set: async () => 'OK',
    } as unknown as FastifyInstance['redis']);
    app.decorateRequest('user', null);
    app.decorateRequest('sessionId', null);
    app.addHook('preHandler', async (req) => {
      const who = (req.headers['x-test-caller'] as Caller | undefined) ?? 'member';
      (req as unknown as { user: unknown }).user = { ...CALLERS[who] };
      (req as unknown as { sessionId: string }).sessionId = 'sess-1';
    });
    await app.register(orgRoutes);
    await app.register(platformRoutes);
    await app.register(superuserRoutes, { prefix: '/superuser' });
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    audit.length = 0;
    store.row = {
      id: ORG_ID,
      name: 'Gilligan Travel',
      slug: 'gilligan-travel-ltd',
      plan: 'pro',
      logo_url: null,
      settings: structuredClone({
        smtp: SMTP,
        oauth: { client_id: 'island-sso', client_secret: OAUTH_SECRET },
        permissions: { members_can_create_api_keys: true },
        launchpad_apps: ['bam'],
      }),
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      updated_at: new Date('2026-11-01T12:00:00.000Z'),
      deleted_at: null,
    };
  });

  const call = (caller: Caller, method: 'GET' | 'PATCH' | 'POST' | 'PUT', url: string, payload?: unknown) =>
    app.inject({ method, url, headers: { 'x-test-caller': caller }, ...(payload ? { payload } : {}) });

  for (const caller of ['member', 'read-key'] as const) {
    it(`GET /org as ${caller} returns settings without the SMTP password or other secrets`, async () => {
      const res = await call(caller, 'GET', '/org');
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expectNoSecret(body);
      expect(body.data.settings.smtp).toEqual({
        host: SMTP.host,
        port: SMTP.port,
        user: SMTP.user,
        from: SMTP.from,
        secure: SMTP.secure,
      });
      expect(body.data.settings.oauth).toEqual({ client_id: 'island-sso' });
      expect(body.data.settings.permissions).toEqual({ members_can_create_api_keys: true });
      expect(body.data.member_count).toBe(3);
    });
  }

  it('PATCH /org echoes the updated row without the password', async () => {
    const res = await call('admin', 'PATCH', '/org', { settings: { launchpad_apps: ['bam', 'banter'] } });
    expect(res.statusCode).toBe(200);
    expectNoSecret(res.json());
    expect(res.json().data.settings.launchpad_apps).toEqual(['bam', 'banter']);
    expect(store.row?.settings.smtp).toEqual(SMTP);
  });

  it('sending the GET /org settings back through PATCH /org keeps the stored password', async () => {
    const read = (await call('admin', 'GET', '/org')).json();
    const res = await call('admin', 'PATCH', '/org', { settings: read.data.settings });
    expect(res.statusCode).toBe(200);
    expect(store.row?.settings.smtp).toEqual(SMTP);
    expect((store.row?.settings.oauth as Record<string, unknown>).client_secret).toBe(OAUTH_SECRET);
  });

  it('a PATCH /org that echoes the mask sentinel does not overwrite the password', async () => {
    await call('admin', 'PATCH', '/org', { settings: { smtp: { password: SECRET_MASK, host: 'relay.gilligantravel.example' } } });
    expect(store.row?.settings.smtp).toEqual({ ...SMTP, host: 'relay.gilligantravel.example' });
  });

  it('GET /org/smtp-settings still shows the masked password to the admin', async () => {
    const res = await call('admin', 'GET', '/org/smtp-settings');
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ configured: true, host: SMTP.host, password: SECRET_MASK });
    expectNoSecret(res.json());
  });

  it('saving the SMTP form without re-entering the password keeps it', async () => {
    const form = (await call('admin', 'GET', '/org/smtp-settings')).json().data;
    const res = await call('admin', 'PUT', '/org/smtp-settings', { ...form, port: 465 });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.password).toBe(SECRET_MASK);
    expect(store.row?.settings.smtp).toEqual({ ...SMTP, port: 465 });
  });

  it('GET /v1/platform/orgs (list) redacts every row', async () => {
    const res = await call('superuser', 'GET', '/v1/platform/orgs');
    expect(res.statusCode).toBe(200);
    expectNoSecret(res.json());
    expect(res.json().data[0].settings.smtp.host).toBe(SMTP.host);
  });

  it('GET /v1/platform/orgs/:id redacts the row', async () => {
    const res = await call('superuser', 'GET', `/v1/platform/orgs/${ORG_ID}`);
    expect(res.statusCode).toBe(200);
    expectNoSecret(res.json());
    expect(res.json().data.settings.smtp.user).toBe(SMTP.user);
  });

  it('POST /v1/platform/orgs redacts the created row', async () => {
    const res = await call('superuser', 'POST', '/v1/platform/orgs', { name: 'Minnow Charters' });
    expect(res.statusCode).toBe(201);
    expectNoSecret(res.json());
  });

  it('PATCH /v1/platform/orgs/:id redacts the response and the audit row', async () => {
    const res = await call('superuser', 'PATCH', `/v1/platform/orgs/${ORG_ID}`, {
      settings: { smtp: { password: 'new-lagoon-pass' } },
    });
    expect(res.statusCode).toBe(200);
    expectNoSecret(res.json());
    expect(JSON.stringify(res.json())).not.toContain('new-lagoon-pass');
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toContain('new-lagoon-pass');
    expect((store.row?.settings.smtp as Record<string, unknown>).password).toBe('new-lagoon-pass');
  });

  it('GET /superuser/organizations/:id redacts settings', async () => {
    const res = await call('superuser', 'GET', `/superuser/organizations/${ORG_ID}`);
    expect(res.statusCode).toBe(200);
    expectNoSecret(res.json());
    expect(res.json().settings.smtp.host).toBe(SMTP.host);
  });

  for (const caller of ['member', 'read-key'] as const) {
    it(`the platform org routes refuse a ${caller} outright`, async () => {
      for (const url of ['/v1/platform/orgs', `/v1/platform/orgs/${ORG_ID}`]) {
        const res = await call(caller, 'GET', url);
        expect(res.statusCode).toBe(403);
        expectNoSecret(res.json());
      }
    });
  }
});
