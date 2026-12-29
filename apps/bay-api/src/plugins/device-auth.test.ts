import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

// Device (bbs_) Bearer tokens through bay-api's real auth plugin and its copy
// of lib/device-auth.ts. bay stands in for the satellites whose auth plugin
// is the same template (bin, blank, blip, blueprint, bench). The org comes
// from X-Org-Id, then the device session's org, then the default membership
// (#518). Only the database is mocked.

const HOME_ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const TOKEN = `bbs_${'C'.repeat(43)}`;

const { executeQueue } = vi.hoisted(() => ({ executeQueue: [] as unknown[][] }));

vi.mock('argon2', () => ({ default: { verify: vi.fn(), hash: vi.fn() } }));

function chain(result: unknown[]) {
  const p = Promise.resolve(result);
  const c = Object.assign(p, {
    from: () => c,
    innerJoin: () => c,
    leftJoin: () => c,
    where: () => c,
    set: () => c,
    limit: () => p,
  });
  return c;
}

vi.mock('../db/index.js', () => ({
  db: {
    select: () =>
      chain([
        { org_id: '11111111-1111-4111-8111-111111111111', role: 'member', is_default: true, joined_at: new Date(2026, 0, 1) },
        { org_id: '22222222-2222-4222-8222-222222222222', role: 'member', is_default: false, joined_at: new Date(2026, 0, 2) },
      ]),
    update: () => chain([]),
    execute: () => Promise.resolve(executeQueue.shift() ?? []),
  },
}));

function sessionRow(over: Record<string, unknown> = {}) {
  return {
    id: 'dev_secret',
    device_id: '66666666-6666-4666-8666-666666666666',
    expires_at: new Date(Date.now() + 30 * 24 * 3600_000 - 60_000), // fresh: no slide
    last_used_at: new Date(),
    active_org_id: OTHER_ORG,
    user_id: USER_ID,
    org_id: HOME_ORG,
    email: 'u@example.com',
    display_name: 'U',
    avatar_url: null,
    timezone: 'UTC',
    is_active: true,
    is_superuser: true,
    ...over,
  };
}

let app: FastifyInstance;

beforeAll(async () => {
  const { default: authPlugin, requireAuth, requireScope } = await import('./auth.js');
  app = Fastify();
  await app.register(cookie);
  await app.register(authPlugin);
  app.get('/whoami', { preHandler: [requireAuth] }, async (request) => ({ user: request.user }));
  app.post('/write', { preHandler: [requireScope('read_write')] }, async () => ({ ok: true }));
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  executeQueue.length = 0;
});

const bearer = { authorization: `Bearer ${TOKEN}` };

describe('device token auth (bay-api template)', () => {
  it('authenticates, without SuperUser powers, with the expiry header', async () => {
    executeQueue.push([sessionRow()]);
    const res = await app.inject({ method: 'GET', url: '/whoami', headers: bearer });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.id).toBe(USER_ID);
    expect(res.json().user.is_superuser).toBe(false);
    expect(res.headers['x-session-expires-at']).toBeDefined();
  });

  it("takes the org from X-Org-Id, then the device session's org, then the default", async () => {
    executeQueue.push([sessionRow({ active_org_id: null })]);
    const res = await app.inject({
      method: 'GET',
      url: '/whoami',
      headers: { ...bearer, 'x-org-id': OTHER_ORG },
    });
    expect(res.json().user.org_id).toBe(OTHER_ORG);
    executeQueue.push([sessionRow()]); // active_org_id: OTHER_ORG
    const pinned = await app.inject({ method: 'GET', url: '/whoami', headers: bearer });
    expect(pinned.json().user.org_id).toBe(OTHER_ORG);
    executeQueue.push([sessionRow({ active_org_id: null })]);
    const dflt = await app.inject({ method: 'GET', url: '/whoami', headers: bearer });
    expect(dflt.json().user.org_id).toBe(HOME_ORG);
  });

  it('passes write-scope checks like a web session', async () => {
    executeQueue.push([sessionRow()]);
    const res = await app.inject({ method: 'POST', url: '/write', headers: bearer });
    expect(res.statusCode).toBe(200);
  });

  it('returns the device 401 codes from requireAuth and requireScope', async () => {
    executeQueue.push([], [{ expires_at: new Date(Date.now() + 3600_000) }]);
    const a = await app.inject({ method: 'GET', url: '/whoami', headers: bearer });
    expect(a.statusCode).toBe(401);
    expect(a.json().error.code).toBe('SESSION_REVOKED');
    executeQueue.push([sessionRow({ is_active: false })]);
    const b = await app.inject({ method: 'POST', url: '/write', headers: bearer });
    expect(b.statusCode).toBe(401);
    expect(b.json().error.code).toBe('ACCOUNT_DISABLED');
  });
});
