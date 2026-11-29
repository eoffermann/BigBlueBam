import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// #444: PATCH /org used to replace organizations.settings wholesale, wiping
// settings.smtp, settings.permissions and every other app's keys. It is now a
// deep JSON merge patch applied under a row lock, with an optional
// expected_updated_at stale check. The real org.service runs here against an
// in-memory row; the fake transaction serializes like SELECT ... FOR UPDATE
// (the real-Postgres proof is org-settings-patch.db.test.ts).

type Row = { id: string; name: string; settings: Record<string, unknown>; updated_at: Date };

const { store, redisDel } = vi.hoisted(() => ({
  store: { row: null as Row | null, lock: Promise.resolve() as Promise<void> },
  redisDel: vi.fn(async () => 1),
}));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', SESSION_TTL_SECONDS: 604800, LOG_LEVEL: 'silent', SMTP_HOST: undefined },
}));
vi.mock('../src/db/index.js', () => {
  const makeTx = () => ({
    select: () => {
      const chain: Record<string, unknown> = {};
      chain.from = () => chain;
      chain.where = () => chain;
      chain.for = async () =>
        store.row
          ? [{ settings: structuredClone(store.row.settings), updated_at: store.row.updated_at }]
          : [];
      return chain;
    },
    update: () => {
      let values: Record<string, unknown> = {};
      const chain: Record<string, unknown> = {};
      chain.set = (v: Record<string, unknown>) => {
        values = v;
        return chain;
      };
      chain.where = () => chain;
      chain.returning = async () => {
        if (!store.row) return [];
        // Yield so a concurrent request would interleave here without the lock.
        await new Promise((r) => setTimeout(r, 5));
        store.row = { ...store.row, ...values } as Row;
        return [store.row];
      };
      return chain;
    },
  });
  const db = {
    // Plain read path used by getOrganization (select().from().where().limit()).
    select: () => {
      const chain: Record<string, unknown> = {};
      chain.from = () => chain;
      chain.where = () => chain;
      chain.limit = async () => (store.row ? [structuredClone(store.row)] : []);
      return chain;
    },
    transaction: async <T>(cb: (tx: ReturnType<typeof makeTx>) => Promise<T>): Promise<T> => {
      const prev = store.lock;
      let release!: () => void;
      store.lock = new Promise<void>((r) => {
        release = r;
      });
      await prev;
      try {
        return await cb(makeTx());
      } finally {
        release();
      }
    },
  };
  return { db, connection: { end: vi.fn() } };
});
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => {},
  requireScope: () => async () => {},
}));

import orgRoutes from '../src/routes/org.routes.js';

const SMTP = { host: 'smtp.gilligantravel.example', port: 587, user: 'skipper', password: 'pw', from: 'ops@gilligantravel.example', secure: false };
const PERMISSIONS = { members_can_create_projects: true, allowed_api_key_scopes: ['read', 'read_write'] };
const LOADED_AT = new Date('2026-11-01T12:00:00.000Z');

describe('PATCH /org settings merge (#444)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorate('redis', {
      del: redisDel,
      get: async () => null,
      set: async () => 'OK',
    } as unknown as FastifyInstance['redis']);
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = { id: 'u1', org_id: 'org-1', role: 'admin', is_superuser: false };
    });
    await app.register(orgRoutes);
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    redisDel.mockClear();
    store.row = {
      id: 'org-1',
      name: 'Gilligan Travel',
      settings: structuredClone({ smtp: SMTP, permissions: PERMISSIONS, launchpad_apps: ['bam'] }),
      updated_at: LOADED_AT,
    };
  });

  const patch = (payload: Record<string, unknown>) => app.inject({ method: 'PATCH', url: '/org', payload });

  it('updating one key leaves smtp and permissions intact', async () => {
    const res = await patch({ settings: { beacon: { public_articles: true } } });
    expect(res.statusCode).toBe(200);
    expect(store.row!.settings).toEqual({
      smtp: SMTP,
      permissions: PERMISSIONS,
      launchpad_apps: ['bam'],
      beacon: { public_articles: true },
    });
    // The response strips the SMTP password (#449); the stored row keeps it.
    const { password: _password, ...smtpWithoutPassword } = SMTP;
    expect(res.json().data.settings.smtp).toEqual(smtpWithoutPassword);
    expect(redisDel).toHaveBeenCalled();
  });

  it('a nested patch keeps the sibling fields of that object', async () => {
    await patch({ settings: { smtp: { host: 'relay.gilligantravel.example' } } });
    expect(store.row!.settings.smtp).toEqual({ ...SMTP, host: 'relay.gilligantravel.example' });
    await patch({ settings: { permissions: { members_can_create_projects: false } } });
    expect(store.row!.settings.permissions).toEqual({ ...PERMISSIONS, members_can_create_projects: false });
  });

  it('an explicit null removes a top-level key and nothing else', async () => {
    await patch({ settings: { launchpad_apps: null } });
    expect(store.row!.settings).toEqual({ smtp: SMTP, permissions: PERMISSIONS });
  });

  it('a name-only patch does not touch settings', async () => {
    await patch({ name: 'Minnow Charters' });
    expect(store.row!.name).toBe('Minnow Charters');
    expect(store.row!.settings).toEqual({ smtp: SMTP, permissions: PERMISSIONS, launchpad_apps: ['bam'] });
  });

  it('concurrent updates of different keys both survive', async () => {
    const [a, b] = await Promise.all([
      patch({ settings: { permissions: { members_can_invite_members: true } } }),
      patch({ settings: { beacon: { public_articles: true } } }),
    ]);
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(store.row!.settings).toEqual({
      smtp: SMTP,
      permissions: { ...PERMISSIONS, members_can_invite_members: true },
      launchpad_apps: ['bam'],
      beacon: { public_articles: true },
    });
  });

  it('a stale expected_updated_at returns 409 STALE_WRITE and writes nothing', async () => {
    const res = await patch({
      settings: { smtp: null },
      expected_updated_at: '2026-10-01T00:00:00.000Z',
    });
    expect(res.statusCode).toBe(409);
    const body = res.json();
    expect(body.error.code).toBe('STALE_WRITE');
    expect(body.error.details).toEqual([{ field: 'expected_updated_at', issue: 'stale' }]);
    expect(typeof body.error.request_id).toBe('string');
    expect(body.current_updated_at).toBe(LOADED_AT.toISOString());
    expect(store.row!.settings.smtp).toEqual(SMTP);
  });

  it('a matching expected_updated_at is accepted', async () => {
    const res = await patch({ settings: { beacon: { x: 1 } }, expected_updated_at: LOADED_AT.toISOString() });
    expect(res.statusCode).toBe(200);
    expect(store.row!.settings.beacon).toEqual({ x: 1 });
  });

  it('returns 404 when the org row does not exist', async () => {
    store.row = null;
    const res = await patch({ settings: { a: 1 } });
    expect(res.statusCode).toBe(404);
  });

  it('DELETE /org/smtp-settings removes only smtp', async () => {
    const res = await app.inject({ method: 'DELETE', url: '/org/smtp-settings' });
    expect(res.statusCode).toBe(200);
    expect(store.row!.settings).toEqual({ permissions: PERMISSIONS, launchpad_apps: ['bam'] });
  });

  it('PUT /org/smtp-settings writes smtp and keeps every other key', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/org/smtp-settings',
      payload: { host: 'relay.gilligantravel.example', port: 465, user: 'skipper', password: '••••••••', from: 'ops@gilligantravel.example', secure: true },
    });
    expect(res.statusCode).toBe(200);
    expect(store.row!.settings).toEqual({
      smtp: { ...SMTP, host: 'relay.gilligantravel.example', port: 465, secure: true },
      permissions: PERMISSIONS,
      launchpad_apps: ['bam'],
    });
  });
});
