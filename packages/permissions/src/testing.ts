// Test support for the services that use this package (import from
// '@bigbluebam/permissions/testing'; never from production code).
//
// buildGatedApp registers an app's real route plugins behind the HTTP
// permissions plugin in 'on' mode (or 'warn', the default posture), with a
// resolver stub that denies two callers (the guest, and an org owner whose
// role was given no permission: 'unpermitted') and allows everyone else.
// catalogReadRoutes lists the routes the permission catalog
// (docs/permissions-action-manifest.json) files as reads for one app, and
// guestReadFailures reports every route that does not hold its gate:
//   - in every mode, the guest is refused with 403, by the route's org-role
//     floor (requireOrgRole) or, in 'on', by its catalog id;
//   - in 'on', the unpermitted owner (who passes every role floor) is
//     refused by the route's catalog id, so the route does enforce it.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import Fastify, { type FastifyInstance, type RouteOptions } from 'fastify';
import { httpPermissionsPlugin } from './index.js';

export const HARNESS_ORG = '71717171-7171-4717-8717-717171717171';
export const HARNESS_GUEST = '72727272-7272-4727-8727-727272727272';
export const HARNESS_VIEWER = '73737373-7373-4737-8737-737373737373';
export const HARNESS_ID = '74747474-7474-4747-8747-747474747474';
export const HARNESS_UNPERMITTED = '75757575-7575-4757-8757-757575757575';

export type HarnessCaller = 'guest' | 'viewer' | 'unpermitted' | null;
export type HarnessMode = 'on' | 'warn';

const CALLER_IDS: Record<Exclude<HarnessCaller, null>, { id: string; role: string }> = {
  guest: { id: HARNESS_GUEST, role: 'guest' },
  viewer: { id: HARNESS_VIEWER, role: 'viewer' },
  unpermitted: { id: HARNESS_UNPERMITTED, role: 'owner' },
};
const DENIED_USERS = new Set([HARNESS_GUEST, HARNESS_UNPERMITTED]);

interface ManifestEntry {
  id: string;
  app: string;
  is_read: boolean;
  sources: { source: string; ref: string }[];
}

const MANIFEST = 'docs/permissions-action-manifest.json';

/** The repo root: the nearest directory at or above cwd holding the catalog. */
function repoRoot(): string {
  let dir = process.cwd();
  for (;;) {
    if (existsSync(join(dir, MANIFEST))) return dir;
    const up = dirname(dir);
    if (up === dir) throw new Error(`${MANIFEST} not found above ${process.cwd()}`);
    dir = up;
  }
}

function loadManifest(): { permissions: ManifestEntry[] } {
  return JSON.parse(readFileSync(resolve(repoRoot(), MANIFEST), 'utf8')) as { permissions: ManifestEntry[] };
}

/** The catalog's is_read flag for a permission id (undefined when not in the catalog). */
export function catalogIsRead(id: string): boolean | undefined {
  return loadManifest().permissions.find((p) => p.id === id)?.is_read;
}

/** 'METHOD /path' -> read permission id, for one app's catalog read ids. */
export function catalogReadRoutes(
  app: string,
  extra: Record<string, string> = {},
  skipIds: Set<string> = new Set(),
): Map<string, string> {
  const out = new Map<string, string>(Object.entries(extra));
  for (const p of loadManifest().permissions) {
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
  mode: HarnessMode;
  routes: { key: string; method: string; url: string }[];
  /** Permission ids the resolver stub was asked about, in order. */
  asked: string[];
  setCaller(role: HarnessCaller): void;
  close(): Promise<void>;
}

export async function buildGatedApp(opts: {
  register: (app: FastifyInstance) => Promise<void>;
  decorate?: (app: FastifyInstance) => void;
  /** BBB_PERMISSIONS_ENFORCE for the permissions plugin; default 'on'. */
  mode?: HarnessMode;
}): Promise<GatedApp> {
  const mode: HarnessMode = opts.mode ?? 'on';
  const asked: string[] = [];
  const routes: GatedApp['routes'] = [];
  let caller: HarnessCaller = 'guest';
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { user_id: string; permission_id: string };
    asked.push(body.permission_id);
    const decision = DENIED_USERS.has(body.user_id) ? 'deny' : 'allow';
    return new Response(JSON.stringify({ data: { decision } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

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
    const who = caller ? CALLER_IDS[caller] : null;
    (req as unknown as { user: unknown }).user = who
      ? {
          id: who.id,
          org_id: HARNESS_ORG,
          active_org_id: HARNESS_ORG,
          role: who.role,
          is_superuser: false,
          api_key_scope: null,
          display_name: 'Caller',
          email: 'caller@example.com',
        }
      : null;
  });
  await app.register(httpPermissionsPlugin, {
    mode,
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
    mode,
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

type ErrorBody = {
  error?: { code?: string; details?: { permission_id?: string; required_role?: string }[] };
};

async function injectAs(g: GatedApp, caller: HarnessCaller, r: { method: string; url: string }) {
  g.setCaller(caller);
  const res = await g.app.inject({
    method: r.method as 'GET',
    url: urlFor(r.url),
    ...(r.method === 'GET' ? {} : { payload: {} }),
  });
  let body: ErrorBody = {};
  try {
    body = res.json();
  } catch {
    /* non-JSON body: counted as a failure by the caller */
  }
  return { status: res.statusCode, body };
}

/** Refused by an org-role floor (requireOrgRole). */
function refusedByRole(status: number, body: ErrorBody): boolean {
  return status === 403 && body.error?.code === 'FORBIDDEN' && Boolean(body.error?.details?.[0]?.required_role);
}

/** Refused by requireCan on `id`. */
function refusedById(status: number, body: ErrorBody, id: string): boolean {
  return status === 403 && body.error?.code === 'PERMISSION_DENIED' && body.error?.details?.[0]?.permission_id === id;
}

/**
 * Inject every route in `readIdByRoute`; return the ones that do not hold
 * their gate (see the header): the guest must be refused in every mode, and
 * in 'on' the unpermitted owner must be refused by the route's id.
 */
export async function guestReadFailures(g: GatedApp, readIdByRoute: Map<string, string>): Promise<string[]> {
  const failures: string[] = [];
  for (const r of g.routes.filter((x) => readIdByRoute.has(x.key))) {
    const expected = readIdByRoute.get(r.key)!;
    const guest = await injectAs(g, 'guest', r);
    const guestRefused =
      refusedByRole(guest.status, guest.body) || (g.mode === 'on' && refusedById(guest.status, guest.body, expected));
    if (!guestRefused) {
      failures.push(`${r.key}: guest got ${guest.status} ${guest.body.error?.code ?? ''} (want 403 in mode ${g.mode})`);
    }
    if (g.mode === 'on') {
      const owner = await injectAs(g, 'unpermitted', r);
      if (!refusedById(owner.status, owner.body, expected)) {
        failures.push(`${r.key}: unpermitted owner got ${owner.status} ${owner.body.error?.code ?? ''} (want 403 ${expected})`);
      }
    }
  }
  g.setCaller('guest');
  return failures;
}

/** Inject each route in `routes` ('METHOD /path' -> id) as the guest; return those not refused by that id. */
export async function guestRouteFailures(g: GatedApp, routes: Record<string, string>): Promise<string[]> {
  const registered = new Set(g.routes.map((r) => r.key));
  const missing = Object.keys(routes)
    .filter((k) => !registered.has(k))
    .map((k) => `${k}: not registered`);
  return [...missing, ...(await guestReadFailures(g, new Map(Object.entries(routes))))];
}
