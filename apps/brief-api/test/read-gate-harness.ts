// Test harness: register an app's real route plugins behind the shared
// permissions plugin in 'on' mode, with a resolver stub that denies one
// caller (the guest) and allows everyone else, and list which routes the
// permission catalog (docs/permissions-action-manifest.json) files as reads.
// The same file sits next to the tests of each app that uses it.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type RouteOptions } from 'fastify';
import { vi } from 'vitest';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';

export const HARNESS_ORG = '71717171-7171-4717-8717-717171717171';
export const HARNESS_GUEST = '72727272-7272-4727-8727-727272727272';
export const HARNESS_VIEWER = '73737373-7373-4737-8737-737373737373';
export const HARNESS_ID = '74747474-7474-4747-8747-747474747474';

interface ManifestEntry {
  id: string;
  app: string;
  is_read: boolean;
  sources: { source: string; ref: string }[];
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** 'METHOD /path' -> read permission id, for one app's catalog read ids. */
export function catalogReadRoutes(
  app: string,
  extra: Record<string, string> = {},
  skipIds: Set<string> = new Set(),
): Map<string, string> {
  const manifest = JSON.parse(
    readFileSync(resolve(ROOT, 'docs/permissions-action-manifest.json'), 'utf8'),
  ) as { permissions: ManifestEntry[] };
  const out = new Map<string, string>(Object.entries(extra));
  for (const p of manifest.permissions) {
    if (p.app !== app || !p.is_read || skipIds.has(p.id)) continue;
    for (const s of p.sources) if (s.source === 'rest') out.set(s.ref, p.id);
  }
  return out;
}

/** A concrete URL for a route path: UUIDs for ids, small integers for versions. */
export function urlFor(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, (_m, name: string) => {
    if (/^v\d?$/.test(name)) return '1';
    if (name === 'format') return 'svg';
    if (name === 'slug') return 'some-slug';
    return HARNESS_ID;
  });
}

export interface GatedApp {
  app: FastifyInstance;
  routes: { key: string; method: string; url: string }[];
  /** Permission ids the resolver stub was asked about, in order. */
  asked: string[];
  setCaller(role: 'guest' | 'viewer' | null): void;
  close(): Promise<void>;
}

export async function buildGatedApp(opts: {
  register: (app: FastifyInstance) => Promise<void>;
  decorate?: (app: FastifyInstance) => void;
}): Promise<GatedApp> {
  const asked: string[] = [];
  const routes: GatedApp['routes'] = [];
  let caller: 'guest' | 'viewer' | null = 'guest';
  const realFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { user_id: string; permission_id: string };
    asked.push(body.permission_id);
    const decision = body.user_id === HARNESS_GUEST ? 'deny' : 'allow';
    return new Response(JSON.stringify({ data: { decision } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  const app = Fastify({ logger: false });
  app.addHook('onRoute', (r: RouteOptions) => {
    if ((r as { websocket?: boolean }).websocket) return;
    const methods = Array.isArray(r.method) ? r.method : [r.method];
    for (const m of methods) {
      if (m === 'HEAD') continue;
      routes.push({ key: `${m} ${r.url}`, method: m, url: r.url });
    }
  });
  app.decorateRequest('user', null);
  opts.decorate?.(app);
  app.addHook('onRequest', async (req) => {
    const id = caller === 'guest' ? HARNESS_GUEST : caller === 'viewer' ? HARNESS_VIEWER : null;
    (req as unknown as { user: unknown }).user = id
      ? {
          id,
          org_id: HARNESS_ORG,
          active_org_id: HARNESS_ORG,
          role: caller,
          is_superuser: false,
          api_key_scope: null,
          display_name: 'Caller',
          email: 'caller@example.com',
        }
      : null;
  });
  await app.register(httpPermissionsPlugin, {
    mode: 'on',
    apiInternalUrl: 'http://api:4000',
    internalSecret: 'x'.repeat(32),
    getCaller: (r) => {
      const u = (r as unknown as { user: { id: string } | null }).user;
      return { user_id: u?.id ?? null, org_id: HARNESS_ORG };
    },
  });
  await opts.register(app);
  await app.ready();
  return {
    app,
    routes,
    asked,
    setCaller(role) {
      caller = role;
    },
    async close() {
      globalThis.fetch = realFetch;
      await app.close();
    },
  };
}

/** Inject every read route as the guest; return the ones that were not refused by their id. */
export async function guestReadFailures(g: GatedApp, readIdByRoute: Map<string, string>): Promise<string[]> {
  g.setCaller('guest');
  const failures: string[] = [];
  for (const r of g.routes.filter((x) => readIdByRoute.has(x.key))) {
    const expected = readIdByRoute.get(r.key)!;
    const res = await g.app.inject({
      method: r.method as 'GET',
      url: urlFor(r.url),
      ...(r.method === 'GET' ? {} : { payload: {} }),
    });
    let body: { error?: { code?: string; details?: { permission_id?: string }[] } } = {};
    try {
      body = res.json();
    } catch {
      /* non-JSON body: counted as a failure below */
    }
    if (
      res.statusCode !== 403 ||
      body.error?.code !== 'PERMISSION_DENIED' ||
      body.error?.details?.[0]?.permission_id !== expected
    ) {
      failures.push(`${r.key}: ${res.statusCode} ${body.error?.code ?? ''} (want 403 ${expected})`);
    }
  }
  return failures;
}
