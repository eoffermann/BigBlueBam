import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Blip's admin surface (ingest keys, purge, transforms, app config) is
// org-admin work and deleting a tracked app is owner work
// (docs/apps/blip/help.md). The routes check the org role themselves, next to
// requireCan, so the rule holds even when requireCan does not block (here it
// is a no-op, as in 'warn' mode) and for browser sessions, which carry no
// API-key scope.

const ORG = '21212121-2121-4121-8121-212121212121';
const CALLER = '23232323-2323-4232-8232-232323232323';
const APP_ID = '24242424-2424-4242-8242-242424242424';

const svc = vi.hoisted(() => ({
  createKey: vi.fn(async () => ({ key_id: 'k1', token: 't' })),
  getApp: vi.fn(async (id: string) => ({ id, name: 'App' })),
  deleteApp: vi.fn(async () => ({ deleted: true })),
  purgeEntries: vi.fn(async () => ({ deleted: 3 })),
  queryEntries: vi.fn(async () => ({ total: 3, rows: [] })),
  setTransform: vi.fn(async () => ({ id: 'tr1' })),
}));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  // Browser sessions carry no API-key scope, so requireScope lets them through.
  requireScope: () => async () => {},
}));
vi.mock('../src/lib/ingest-keys.js', () => ({
  KEY_CACHE_PREFIX: 'blip:key:',
  KEY_INVALIDATE_CHANNEL: 'blip:key:invalidate',
}));
vi.mock('../src/lib/queue.js', () => ({ enqueueExport: vi.fn() }));
vi.mock('../src/services/key.service.js', () => ({ createKey: svc.createKey }));
vi.mock('../src/services/app.service.js', () => ({ getApp: svc.getApp, deleteApp: svc.deleteApp }));
vi.mock('../src/services/entry.service.js', () => ({
  queryEntries: svc.queryEntries,
  tailEntries: vi.fn(),
  purgeEntries: svc.purgeEntries,
}));
vi.mock('../src/services/transform.service.js', () => ({
  setTransform: svc.setTransform,
  getTransform: vi.fn(),
}));

import keysRoutes from '../src/routes/keys.routes.js';
import entriesRoutes from '../src/routes/entries.routes.js';
import transformsRoutes from '../src/routes/transforms.routes.js';
import appsRoutes from '../src/routes/apps.routes.js';

let currentRole = 'member';

describe('Blip admin routes check the org role', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('redis', { del: vi.fn(async () => 1), publish: vi.fn(async () => 1) } as any);
    // requireCan stand-in that never blocks, like 'warn' mode.
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: CALLER,
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(keysRoutes);
    await app.register(entriesRoutes);
    await app.register(transformsRoutes);
    await app.register(appsRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => vi.clearAllMocks());

  const adminRoutes = [
    { name: 'mint an ingest key', method: 'POST' as const, url: `/apps/${APP_ID}/keys`, payload: {}, svc: svc.createKey },
    {
      name: 'purge entries',
      method: 'POST' as const,
      url: `/apps/${APP_ID}/entries/purge`,
      payload: { report_type: 'log', confirm_action: true },
      svc: svc.purgeEntries,
    },
    {
      name: 'set a transform',
      method: 'PUT' as const,
      url: `/apps/${APP_ID}/transform`,
      payload: { rules: [] },
      svc: svc.setTransform,
    },
  ];

  for (const role of ['viewer', 'guest', 'member']) {
    for (const r of adminRoutes) {
      it(`an org ${role} cannot ${r.name}`, async () => {
        currentRole = role;
        const res = await app.inject({ method: r.method, url: r.url, payload: r.payload });
        expect(res.statusCode).toBe(403);
        expect(r.svc).not.toHaveBeenCalled();
      });
    }
  }

  for (const role of ['admin', 'owner']) {
    it(`an org ${role} can mint an ingest key`, async () => {
      currentRole = role;
      const res = await app.inject({ method: 'POST', url: `/apps/${APP_ID}/keys`, payload: {} });
      expect(res.statusCode).toBe(201);
      expect(svc.createKey).toHaveBeenCalledTimes(1);
    });
    it(`an org ${role} can purge entries`, async () => {
      currentRole = role;
      const res = await app.inject({
        method: 'POST',
        url: `/apps/${APP_ID}/entries/purge`,
        payload: { report_type: 'log', confirm_action: true },
      });
      expect(res.statusCode).toBe(200);
      expect(svc.purgeEntries).toHaveBeenCalledTimes(1);
    });
  }

  it('an org admin cannot delete a tracked app; that is owner work', async () => {
    currentRole = 'admin';
    const res = await app.inject({ method: 'DELETE', url: `/apps/${APP_ID}?confirm=true` });
    expect(res.statusCode).toBe(403);
    expect(svc.deleteApp).not.toHaveBeenCalled();
  });

  it('the org owner can delete a tracked app', async () => {
    currentRole = 'owner';
    const res = await app.inject({ method: 'DELETE', url: `/apps/${APP_ID}?confirm=true` });
    expect(res.statusCode).toBe(200);
    expect(svc.deleteApp).toHaveBeenCalledTimes(1);
  });
});
