import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';

// Every Blip read route enforces the read permission the catalog defines for
// it (blip.app.read, blip.view.read, blip.timelapse.read, blip.watch.read),
// and the live-tail socket enforces blip.entry.read, the same id the REST
// entry query uses. The role defaults decide: the built-in Guest role holds
// none of these grants, Viewer holds them all.
//
// requireCan refuses only when BBB_PERMISSIONS_ENFORCE is 'on', so the
// routes and the socket also carry an org-viewer floor that refuses a guest
// in every mode. The suite runs in 'on' and in 'warn' against a resolver
// stub that denies the guest and an owner whose role was given no Blip
// grant ('unpermitted'), and allows everyone else.

const ORG = '51515151-5151-4151-8151-515151515151';
const CALLER = '52525252-5252-4252-8252-525252525252';
const APP_ID = '53535353-5353-4353-8353-535353535353';
const JOB = '54545454-5454-4454-8454-545454545454';
const WATCH = '55555555-5555-4555-8555-555555555555';

const { svc } = vi.hoisted(() => ({
  svc: {
    listApps: vi.fn(async () => [{ id: 'a' }]),
    getApp: vi.fn(async (id: string) => ({ id, name: 'App' })),
    getAppHealth: vi.fn(async () => ({ ok: true })),
    listReportTypes: vi.fn(async () => ['log']),
    listViews: vi.fn(async () => []),
    getJob: vi.fn(async () => ({ id: 'j' })),
    listJobs: vi.fn(async () => []),
    listWatches: vi.fn(async () => []),
    getWatch: vi.fn(async () => ({ id: 'w' })),
    watchHistory: vi.fn(async () => []),
    listRetention: vi.fn(async () => []),
    getTransform: vi.fn(async () => ({ rules: [] })),
    backfillEntries: vi.fn(async () => [
      { seq: '1', payload: { msg: 'one' } },
      { seq: '2', payload: { msg: 'two' } },
    ]),
  },
}));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', REDIS_URL: 'redis://localhost:6379' },
}));
vi.mock('../src/db/index.js', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'from', 'where', 'orderBy', 'innerJoin', 'leftJoin']) chain[m] = () => chain;
  chain.limit = async () => [{ id: '53535353-5353-4353-8353-535353535353' }];
  return { db: chain, connection: { end: vi.fn() } };
});
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/lib/broadcast.js', () => ({
  tailChannel: (id: string, t: string) => `blip:tail:${id}:${t}`,
}));
vi.mock('../src/lib/queue.js', () => ({ enqueueExport: vi.fn(), enqueueTimelapse: vi.fn() }));
vi.mock('../src/services/app.service.js', () => ({
  listApps: svc.listApps,
  getApp: svc.getApp,
  getAppHealth: svc.getAppHealth,
  listReportTypes: svc.listReportTypes,
}));
vi.mock('../src/services/view.service.js', () => ({ listViews: svc.listViews }));
vi.mock('../src/services/timelapse.service.js', () => ({ getJob: svc.getJob, listJobs: svc.listJobs }));
vi.mock('../src/services/watch.service.js', () => ({
  listWatches: svc.listWatches,
  getWatch: svc.getWatch,
  watchHistory: svc.watchHistory,
}));
vi.mock('../src/services/retention.service.js', () => ({ listRetention: svc.listRetention }));
vi.mock('../src/services/transform.service.js', () => ({ getTransform: svc.getTransform }));
vi.mock('../src/services/entry.service.js', () => ({ backfillEntries: svc.backfillEntries }));
vi.mock('ioredis', () => {
  class FakeRedis {
    status = 'wait';
    on() {
      return this;
    }
    async connect() {
      this.status = 'ready';
    }
    async subscribe() {}
    async unsubscribe() {}
    disconnect() {}
  }
  return { default: FakeRedis };
});

import appsRoutes from '../src/routes/apps.routes.js';
import viewsRoutes from '../src/routes/views.routes.js';
import timelapseRoutes from '../src/routes/timelapse.routes.js';
import watchesRoutes from '../src/routes/watches.routes.js';
import retentionRoutes from '../src/routes/retention.routes.js';
import transformsRoutes from '../src/routes/transforms.routes.js';
import wsRoutes from '../src/routes/ws.routes.js';

let currentRole = 'guest';
const checked: string[] = [];

// Built-in defaults for the Blip read ids: Owner, Admin, Member and Viewer
// allowed; Guest denied. 'unpermitted' is an owner whose role holds no grant.
function decisionFor(role: string): 'allow' | 'deny' {
  return role === 'guest' || role === 'unpermitted' ? 'deny' : 'allow';
}

type ErrBody = { error?: { code?: string; details?: Array<{ required_role?: string }> } };

const reads: Array<{ url: string; permission: string; fn: ReturnType<typeof vi.fn> }> = [
  { url: '/apps', permission: 'blip.app.read', fn: svc.listApps },
  { url: `/apps/${APP_ID}`, permission: 'blip.app.read', fn: svc.getApp },
  { url: `/apps/${APP_ID}/types`, permission: 'blip.app.read', fn: svc.listReportTypes },
  { url: `/apps/${APP_ID}/retention`, permission: 'blip.app.read', fn: svc.listRetention },
  { url: `/apps/${APP_ID}/transform`, permission: 'blip.app.read', fn: svc.getTransform },
  { url: `/apps/${APP_ID}/types/log/views`, permission: 'blip.view.read', fn: svc.listViews },
  { url: `/timelapse/${JOB}`, permission: 'blip.timelapse.read', fn: svc.getJob },
  { url: `/apps/${APP_ID}/timelapse`, permission: 'blip.timelapse.read', fn: svc.listJobs },
  { url: `/watches/${WATCH}`, permission: 'blip.watch.read', fn: svc.getWatch },
  { url: `/watches/${WATCH}/history`, permission: 'blip.watch.read', fn: svc.watchHistory },
  { url: `/apps/${APP_ID}/watches`, permission: 'blip.watch.read', fn: svc.listWatches },
];

describe.each(['on', 'warn'] as const)('Blip read routes hold their gate (BBB_PERMISSIONS_ENFORCE=%s)', (mode) => {
  let app: FastifyInstance;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { permission_id: string };
      checked.push(body.permission_id);
      return new Response(JSON.stringify({ data: { decision: decisionFor(currentRole) } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    app = Fastify({ logger: false });
    app.decorate('redis', { del: vi.fn(async () => 1), publish: vi.fn(async () => 1) } as never);
    app.decorateRequest('user', null);
    app.addHook('onRequest', async (req) => {
      (req as unknown as { user: unknown }).user = {
        id: CALLER,
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole === 'unpermitted' ? 'owner' : currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(httpPermissionsPlugin, {
      mode,
      apiInternalUrl: 'http://api:4000',
      internalSecret: 'x'.repeat(32),
      getCaller: (r) => ({
        user_id: (r as unknown as { user: { id: string } | null }).user?.id ?? null,
        org_id: ORG,
      }),
    });
    await app.register(websocket);
    await app.register(appsRoutes);
    await app.register(viewsRoutes);
    await app.register(timelapseRoutes);
    await app.register(watchesRoutes);
    await app.register(retentionRoutes);
    await app.register(transformsRoutes);
    await app.register(wsRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    globalThis.fetch = realFetch;
  });
  beforeEach(() => {
    vi.clearAllMocks();
    checked.length = 0;
  });

  for (const r of reads) {
    it(`the guest role is refused GET ${r.url} by the viewer floor`, async () => {
      currentRole = 'guest';
      const res = await app.inject({ method: 'GET', url: r.url });
      expect(res.statusCode).toBe(403);
      const err = (res.json() as ErrBody).error;
      expect(err?.code).toBe('FORBIDDEN');
      expect(err?.details?.[0]?.required_role).toBe('viewer');
      expect(r.fn).not.toHaveBeenCalled();
    });

    if (mode === 'on') {
      it(`an owner without the grant is refused GET ${r.url} by ${r.permission}`, async () => {
        currentRole = 'unpermitted';
        const res = await app.inject({ method: 'GET', url: r.url });
        expect(res.statusCode).toBe(403);
        expect(res.json().error.code).toBe('PERMISSION_DENIED');
        expect(checked).toContain(r.permission);
        expect(r.fn).not.toHaveBeenCalled();
      });
    }

    it(`the viewer role reads GET ${r.url}`, async () => {
      currentRole = 'viewer';
      const res = await app.inject({ method: 'GET', url: r.url });
      expect(res.statusCode).toBe(200);
      expect(checked).toContain(r.permission);
      expect(r.fn).toHaveBeenCalled();
    });
  }

  async function tail(role: string) {
    currentRole = role;
    const frames: Array<Record<string, unknown>> = [];
    let closeCode: number | null = null;
    const ws = await app.injectWS('/ws', {}, {
      onInit: (c) => {
        c.on('message', (raw: Buffer) => frames.push(JSON.parse(raw.toString())));
        c.on('close', (code: number) => {
          closeCode = code;
        });
      },
    });
    ws.send(JSON.stringify({ type: 'subscribe', tracked_app_id: APP_ID, report_type: 'log', since_seq: 0 }));
    const start = Date.now();
    while (Date.now() - start < 1500 && closeCode === null && !frames.some((f) => f.type === 'backfill')) {
      await new Promise((r) => setTimeout(r, 20));
    }
    ws.terminate();
    return { frames, closeCode: closeCode as number | null };
  }

  it('the guest role is refused the live-tail socket with close code 4003 and gets no entries', async () => {
    const { frames, closeCode } = await tail('guest');
    expect(closeCode).toBe(4003);
    // The viewer floor refuses before the resolver is asked.
    expect(checked).not.toContain('blip.entry.read');
    expect(frames.some((f) => f.type === 'backfill' || f.type === 'entry')).toBe(false);
    expect(svc.backfillEntries).not.toHaveBeenCalled();
  });

  if (mode === 'on') {
    it('an owner without blip.entry.read is refused the live-tail socket with close code 4003', async () => {
      const { frames, closeCode } = await tail('unpermitted');
      expect(closeCode).toBe(4003);
      expect(checked).toContain('blip.entry.read');
      expect(frames.some((f) => f.type === 'backfill' || f.type === 'entry')).toBe(false);
    });
  }

  it('the viewer role gets the backfill on the live-tail socket', async () => {
    const { frames, closeCode } = await tail('viewer');
    expect(closeCode).toBeNull();
    expect(checked).toContain('blip.entry.read');
    const backfill = frames.find((f) => f.type === 'backfill') as { entries?: unknown[] } | undefined;
    expect(backfill?.entries).toHaveLength(2);
  });
});
