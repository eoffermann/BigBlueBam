import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance, type RouteOptions } from 'fastify';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';

// Every Blip REST route (the bearer-token ingest edge aside) carries an
// org-role floor next to requireCan, so it holds in every
// BBB_PERMISSIONS_ENFORCE mode: 'viewer' on reads, 'member' on the writes
// members hold by default (saved views, export, timelapse, watch test),
// 'admin' on the admin surface (keys, purge, transforms, retention, fields,
// watches, app config) and 'owner' on deleting a tracked app. The suite runs
// in 'warn' (the compose default, where requireCan never refuses) with a
// resolver stub that allows everything: only the floor can refuse.

const ORG = '61616161-6161-4161-8161-616161616161';
const CALLER = '62626262-6262-4262-8262-626262626262';
const ID = '63636363-6363-4363-8363-636363636363';

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', REDIS_URL: 'redis://localhost:6379' },
}));
vi.mock('../src/db/index.js', () => {
  // Any query fails: a caller who passes the floor reaches the handler and
  // gets an error, which this suite tells apart from a floor refusal.
  const db = new Proxy(
    {},
    {
      get() {
        throw new Error('no database in this test');
      },
    },
  );
  return { db, connection: { end: vi.fn() } };
});
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/lib/queue.js', () => ({
  enqueueExport: vi.fn(async () => undefined),
  enqueueTimelapse: vi.fn(async () => undefined),
  enqueueFieldIndex: vi.fn(async () => undefined),
  enqueueIngest: vi.fn(async () => undefined),
}));
vi.mock('../src/lib/storage.js', () => ({
  getDriver: () => {
    throw new Error('no storage in this test');
  },
}));

import appsRoutes from '../src/routes/apps.routes.js';
import capturesRoutes from '../src/routes/captures.routes.js';
import entriesRoutes from '../src/routes/entries.routes.js';
import fieldsRoutes from '../src/routes/fields.routes.js';
import keysRoutes from '../src/routes/keys.routes.js';
import retentionRoutes from '../src/routes/retention.routes.js';
import timelapseRoutes from '../src/routes/timelapse.routes.js';
import transformsRoutes from '../src/routes/transforms.routes.js';
import viewsRoutes from '../src/routes/views.routes.js';
import watchesRoutes from '../src/routes/watches.routes.js';

const ROLES = ['guest', 'viewer', 'member', 'admin', 'owner'] as const;
type Role = (typeof ROLES)[number];

const FLOORS: Record<string, Role> = {
  'POST /apps': 'admin',
  'GET /apps': 'viewer',
  'GET /apps/:id': 'viewer',
  'PATCH /apps/:id': 'admin',
  'DELETE /apps/:id': 'owner',
  'POST /apps/:id/collection': 'admin',
  'PUT /apps/:id/rate-limit': 'admin',
  'GET /apps/:id/types': 'viewer',
  'GET /captures/:ref/url': 'viewer',
  'POST /apps/:id/entries/query': 'viewer',
  'POST /apps/:id/entries/tail': 'viewer',
  'POST /apps/:id/entries/purge': 'admin',
  'POST /apps/:id/entries/export': 'member',
  'GET /apps/:id/types/:t/fields': 'viewer',
  'POST /apps/:id/types/:t/fields/:f/index': 'admin',
  'POST /apps/:id/types/:t/fields/:f/metric': 'admin',
  'POST /apps/:id/keys': 'admin',
  'GET /apps/:id/keys': 'admin',
  'POST /keys/:id/suspend': 'admin',
  'POST /keys/:id/revoke': 'admin',
  'PATCH /keys/:id': 'admin',
  'GET /apps/:id/retention': 'viewer',
  'PUT /apps/:id/retention': 'admin',
  'POST /apps/:id/timelapse': 'member',
  'GET /timelapse/:id': 'viewer',
  'GET /apps/:id/timelapse': 'viewer',
  'GET /apps/:id/transform': 'viewer',
  'PUT /apps/:id/transform': 'admin',
  'POST /views': 'member',
  'GET /apps/:id/types/:t/views': 'viewer',
  'PATCH /views/:id': 'member',
  'DELETE /views/:id': 'member',
  'POST /apps/:id/watches': 'admin',
  'GET /apps/:id/watches': 'viewer',
  'POST /apps/:id/watches/test': 'member',
  'GET /watches/:id': 'viewer',
  'PATCH /watches/:id': 'admin',
  'POST /watches/:id/enabled': 'admin',
  'DELETE /watches/:id': 'admin',
  'GET /watches/:id/history': 'viewer',
};

type ErrBody = { error?: { code?: string; details?: Array<{ required_role?: string }> } };

describe("Blip routes hold their org-role floor (BBB_PERMISSIONS_ENFORCE=warn)", () => {
  let app: FastifyInstance;
  let role: Role = 'guest';
  const routes: string[] = [];
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ data: { decision: 'allow' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    ) as unknown as typeof fetch;
    app = Fastify({ logger: false });
    app.addHook('onRoute', (r: RouteOptions) => {
      for (const m of Array.isArray(r.method) ? r.method : [r.method]) {
        if (m !== 'HEAD') routes.push(`${m} ${r.url}`);
      }
    });
    app.decorate('redis', new Proxy({}, { get: () => async () => null }) as never);
    app.decorateRequest('user', null);
    app.addHook('onRequest', async (req) => {
      (req as unknown as { user: unknown }).user = {
        id: CALLER,
        org_id: ORG,
        active_org_id: ORG,
        role,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(httpPermissionsPlugin, {
      mode: 'warn',
      apiInternalUrl: 'http://api:4000',
      internalSecret: 'x'.repeat(32),
      getCaller: (r) => ({
        user_id: (r as unknown as { user: { id: string } | null }).user?.id ?? null,
        org_id: ORG,
      }),
    });
    for (const plugin of [
      appsRoutes,
      capturesRoutes,
      entriesRoutes,
      fieldsRoutes,
      keysRoutes,
      retentionRoutes,
      timelapseRoutes,
      transformsRoutes,
      viewsRoutes,
      watchesRoutes,
    ]) {
      await app.register(plugin);
    }
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    globalThis.fetch = realFetch;
  });

  it('every registered route has an expected floor', () => {
    expect(routes.filter((k) => !(k in FLOORS))).toEqual([]);
    expect(Object.keys(FLOORS).filter((k) => !routes.includes(k))).toEqual([]);
  });

  async function inject(as: Role, key: string) {
    role = as;
    const [method, path] = key.split(' ') as [string, string];
    const url = path.replace(/:([A-Za-z]+)/g, (_m, name: string) => (name === 't' || name === 'f' ? 'log' : ID));
    const res = await app.inject({
      method: method as 'GET',
      url,
      ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }),
    });
    let err: ErrBody['error'];
    try {
      err = (res.json() as ErrBody).error;
    } catch {
      err = undefined;
    }
    return { status: res.statusCode, required: err?.details?.[0]?.required_role, code: err?.code };
  }

  it('each role below a route floor is refused with 403 naming the floor', async () => {
    const failures: string[] = [];
    for (const [key, floor] of Object.entries(FLOORS)) {
      for (const below of ROLES.slice(0, ROLES.indexOf(floor))) {
        const r = await inject(below, key);
        if (r.status !== 403 || r.code !== 'FORBIDDEN' || r.required !== floor) {
          failures.push(`${key} as ${below}: ${r.status} ${r.code ?? ''} ${r.required ?? ''}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('a caller at the floor is not refused by it', async () => {
    const failures: string[] = [];
    for (const [key, floor] of Object.entries(FLOORS)) {
      const r = await inject(floor, key);
      if (r.required !== undefined) failures.push(`${key} as ${floor}: refused, needs ${r.required}`);
    }
    expect(failures).toEqual([]);
  });
});
