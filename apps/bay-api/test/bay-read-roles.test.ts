import { describe, it, expect, vi, beforeAll, afterAll, afterEach, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';

// Bay read routes enforce the read permission the catalog defines for
// them, so the built-in role defaults decide who reads assets, versions,
// annotations, decisions and share links (Owner, Admin, Member, Viewer; not
// Guest). The realtime socket checks the same version read before it
// subscribes, and closes with 4003 when the caller may not read.
//
// A share-link list carries the working token and URL only for callers who
// pass every gate on minting a link: org member and up, an API key (if any)
// with read_write scope, and the create permission.
//
// Each case runs with the permissions plugin (and the socket's check) in
// 'on' mode and in 'warn' mode. In 'on' the mocked resolver answers from
// the role defaults the grant migrations seed for each id. In 'warn' the
// resolver never refuses, so the same results hold only because each read
// also carries an org-role gate.

const ORG = 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1';
const CALLER = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';
const ASSET = 'b4b4b4b4-b4b4-4b4b-8b4b-b4b4b4b4b4b4';
const VERSION = 'b5b5b5b5-b5b5-4b5b-8b5b-b5b5b5b5b5b5';
const TOKEN = 'f'.repeat(48);

const RANK = ['guest', 'viewer', 'member', 'admin', 'owner'] as const;
type Role = (typeof RANK)[number];
const MODES = ['on', 'warn'] as const;
type Mode = (typeof MODES)[number];

const DEFAULTS: Record<string, Role> = {
  'bay.asset.list': 'viewer',
  'bay.asset.get': 'viewer',
  'bay.asset_version.get': 'viewer',
  'bay.version.get': 'viewer',
  'bay.version_annotation.get': 'viewer',
  'bay.version_decision.get': 'viewer',
  'bay.review_link.list': 'viewer',
  'bay.review_link.create': 'member',
};

const h = vi.hoisted(() => ({
  role: 'viewer' as string,
  apiKeyScope: null as string | null,
  denied: new Set<string>(),
  asked: [] as string[],
  subscribed: [] as string[],
  linkRows: [] as unknown[],
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    REDIS_URL: 'redis://localhost:6379',
    PUBLIC_URL: 'https://bay.example',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    INTERNAL_SERVICE_SECRET: 'x'.repeat(32),
    BBB_PERMISSIONS_ENFORCE: 'on' as string,
  },
}));

const { svc } = vi.hoisted(() => ({
  svc: {
    listAssets: vi.fn(async () => [{ id: 'a' }]),
    getAsset: vi.fn(async () => ({ id: 'a' })),
    listVersions: vi.fn(async () => [{ id: 'v' }]),
    getVersion: vi.fn(async () => ({ id: 'v' })),
    listAnnotations: vi.fn(async () => [{ id: 'n' }]),
    listDecisions: vi.fn(async () => [{ id: 'd' }]),
  },
}));

vi.mock('../src/env.js', () => ({ env: h.env }));
vi.mock('../src/db/index.js', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'from', 'where', 'leftJoin', 'innerJoin']) chain[m] = () => chain;
  chain.orderBy = async () => h.linkRows;
  return { db: chain, connection: { end: vi.fn() } };
});
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/lib/broadcast.js', () => ({
  broadcastToVersion: vi.fn(),
  versionChannel: (id: string) => `bay:version:${id}`,
}));
vi.mock('../src/lib/bin-asset-ref.js', () => ({ assertBinAssetAccessible: vi.fn(async () => {}) }));
vi.mock('../src/services/asset.service.js', () => ({
  listAssets: svc.listAssets,
  getAsset: svc.getAsset,
}));
vi.mock('../src/services/version.service.js', () => ({
  listVersions: svc.listVersions,
  getVersion: svc.getVersion,
}));
vi.mock('../src/services/annotation.service.js', () => ({ listAnnotations: svc.listAnnotations }));
vi.mock('../src/services/decision.service.js', () => ({ listDecisions: svc.listDecisions }));
vi.mock('ioredis', () => {
  class FakeRedis {
    status = 'wait';
    on() {
      return this;
    }
    async connect() {
      this.status = 'ready';
    }
    async subscribe(...chans: string[]) {
      h.subscribed.push(...chans);
    }
    async unsubscribe() {}
    disconnect() {}
  }
  return { default: FakeRedis };
});

function resolverFetch() {
  return vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { permission_id?: string };
    const id = body.permission_id ?? '';
    h.asked.push(id);
    const min = DEFAULTS[id];
    const allow =
      min !== undefined && !h.denied.has(id) && RANK.indexOf(h.role as Role) >= RANK.indexOf(min);
    return new Response(JSON.stringify({ data: { decision: allow ? 'allow' : 'deny' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

async function buildApp(mode: Mode, register: (app: FastifyInstance) => Promise<void>) {
  const app = Fastify({ logger: false });
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (req) => {
    (req as unknown as { user: unknown }).user = {
      id: CALLER,
      org_id: ORG,
      active_org_id: ORG,
      role: h.role,
      is_superuser: false,
      api_key_scope: h.apiKeyScope,
    };
  });
  await app.register(httpPermissionsPlugin, {
    mode,
    apiInternalUrl: 'http://api:4000',
    internalSecret: 'x'.repeat(32),
    selfCheck: false,
    getCaller: (r) => ({
      user_id: (r as unknown as { user: { id: string } }).user?.id ?? null,
      org_id: ORG,
    }),
  });
  await register(app);
  await app.ready();
  return app;
}

const realFetch = globalThis.fetch;

const steps: Array<{ url: string; permission: string; fn?: ReturnType<typeof vi.fn> }> = [
  { url: '/assets', permission: 'bay.asset.list', fn: svc.listAssets },
  { url: `/assets/${ASSET}`, permission: 'bay.asset.get', fn: svc.getAsset },
  { url: `/assets/${ASSET}/versions`, permission: 'bay.asset_version.get', fn: svc.listVersions },
  { url: `/versions/${VERSION}`, permission: 'bay.version.get', fn: svc.getVersion },
  { url: `/versions/${VERSION}/annotations`, permission: 'bay.version_annotation.get', fn: svc.listAnnotations },
  { url: `/versions/${VERSION}/decisions`, permission: 'bay.version_decision.get', fn: svc.listDecisions },
  { url: `/review-links?asset_id=${ASSET}`, permission: 'bay.review_link.list' },
];

for (const mode of MODES) {
  describe(`Bay read routes enforce the read permission (${mode} mode)`, () => {
    let app: FastifyInstance;

    beforeAll(async () => {
      h.env.BBB_PERMISSIONS_ENFORCE = mode;
      globalThis.fetch = resolverFetch();
      app = await buildApp(mode, async (a) => {
        await a.register((await import('../src/routes/assets.routes.js')).default);
        await a.register((await import('../src/routes/annotations.routes.js')).default);
        await a.register((await import('../src/routes/decisions.routes.js')).default);
        await a.register((await import('../src/routes/review-links.routes.js')).default);
      });
    });
    afterAll(async () => {
      globalThis.fetch = realFetch;
      h.env.BBB_PERMISSIONS_ENFORCE = 'on';
      await app.close();
    });
    beforeEach(() => {
      vi.clearAllMocks();
      h.asked.length = 0;
      h.apiKeyScope = null;
      h.denied.clear();
      h.linkRows = [
        { id: 'l1', org_id: ORG, asset_id: ASSET, token: TOKEN, allow_comments: true, revoked_at: null },
      ];
    });

    for (const step of steps) {
      const label = `GET ${step.url.replace(ASSET, ':id').replace(VERSION, ':id')}`;
      const min = DEFAULTS[step.permission]!;
      for (const role of RANK) {
        const allowed = RANK.indexOf(role) >= RANK.indexOf(min);
        it(`${label} by an org ${role} is ${allowed ? 'allowed' : 'refused'}`, async () => {
          h.role = role;
          const res = await app.inject({ method: 'GET', url: step.url });
          if (allowed) {
            expect(h.asked).toContain(step.permission);
            expect(res.statusCode).toBe(200);
            if (step.fn) expect(step.fn).toHaveBeenCalled();
          } else {
            expect(res.statusCode).toBe(403);
            if (step.fn) expect(step.fn).not.toHaveBeenCalled();
            expect(JSON.stringify(res.json())).not.toContain(TOKEN);
          }
        });
      }
    }

    async function listLinks() {
      const res = await app.inject({ method: 'GET', url: `/review-links?asset_id=${ASSET}` });
      expect(res.statusCode).toBe(200);
      return { body: res.body, link: res.json().data[0] };
    }

    it('a viewer sees the share links without their token or URL', async () => {
      h.role = 'viewer';
      const { body, link } = await listLinks();
      expect(link.id).toBe('l1');
      expect(link.token).toBeNull();
      expect(link.url).toBeNull();
      expect(body).not.toContain(TOKEN);
    });

    it('a member sees the share links with their token and URL', async () => {
      h.role = 'member';
      const { link } = await listLinks();
      expect(link.token).toBe(TOKEN);
      expect(link.url).toBe(`https://bay.example/bay/r/${TOKEN}`);
      expect(h.asked).toContain('bay.review_link.create');
    });

    it('a member using a read-only API key sees no token or URL', async () => {
      h.role = 'member';
      h.apiKeyScope = 'read';
      const { body, link } = await listLinks();
      expect(link.token).toBeNull();
      expect(link.url).toBeNull();
      expect(body).not.toContain(TOKEN);
    });

    it('a member with a read_write API key sees the token and URL', async () => {
      h.role = 'member';
      h.apiKeyScope = 'read_write';
      const { link } = await listLinks();
      expect(link.token).toBe(TOKEN);
    });

    if (mode === 'on') {
      it('a member whose org withholds share-link creation sees no token or URL', async () => {
        h.role = 'member';
        h.denied.add('bay.review_link.create');
        const { body, link } = await listLinks();
        expect(link.token).toBeNull();
        expect(link.url).toBeNull();
        expect(body).not.toContain(TOKEN);
      });
    }
  });

  describe(`Bay realtime socket checks the version read before subscribing (${mode} mode)`, () => {
    let app: FastifyInstance | null = null;

    beforeEach(() => {
      h.env.BBB_PERMISSIONS_ENFORCE = mode;
      globalThis.fetch = resolverFetch();
      h.asked.length = 0;
      h.subscribed.length = 0;
      h.apiKeyScope = null;
      h.denied.clear();
      vi.clearAllMocks();
    });
    afterEach(async () => {
      globalThis.fetch = realFetch;
      h.env.BBB_PERMISSIONS_ENFORCE = 'on';
      if (app) await app.close();
      app = null;
    });

    async function subscribeAs(role: Role) {
      h.role = role;
      app = await buildApp(mode, async (a) => {
        await a.register(websocket);
        await a.register((await import('../src/routes/ws.routes.js')).default);
      });
      const ws = await (app as unknown as { injectWS: (path: string) => Promise<any> }).injectWS('/ws');
      const frames: Array<Record<string, unknown>> = [];
      let closeCode: number | null = null;
      ws.on('message', (raw: Buffer) => frames.push(JSON.parse(String(raw))));
      ws.on('close', (code: number) => {
        closeCode = code;
      });
      ws.send(JSON.stringify({ type: 'subscribe', version_id: VERSION }));
      const start = Date.now();
      while (Date.now() - start < 3000) {
        if (closeCode !== null || frames.some((f) => f.type === 'subscribed')) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      try {
        ws.terminate();
      } catch {
        /* already closed */
      }
      return { frames, closeCode: closeCode as number | null };
    }

    it('closes a guest socket with 4003 and subscribes to nothing', async () => {
      const { frames, closeCode } = await subscribeAs('guest');
      expect(closeCode).toBe(4003);
      expect(frames.some((f) => f.type === 'subscribed')).toBe(false);
      expect(h.subscribed).toEqual([]);
    });

    it('subscribes a viewer to the version channel', async () => {
      const { frames, closeCode } = await subscribeAs('viewer');
      expect(h.asked).toContain('bay.version.get');
      expect(closeCode).toBeNull();
      expect(frames.some((f) => f.type === 'subscribed')).toBe(true);
      expect(h.subscribed).toEqual([`bay:version:${VERSION}`]);
    });
  });
}
