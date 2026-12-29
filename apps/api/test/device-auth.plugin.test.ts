import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

// Device (bbs_) Bearer tokens through the real Bam auth plugin. The token
// lookup itself (device-session.service) is mocked; its decision logic is
// covered in packages/shared and its SQL in device-session.db.test.ts.

const HOME_ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const DEVICE_ID = '66666666-6666-4666-8666-666666666666';
const TOKEN = `bbs_${'A'.repeat(43)}`;

const { authResult, argonVerify } = vi.hoisted(() => ({
  authResult: { current: null as unknown },
  argonVerify: vi.fn(),
}));

vi.mock('argon2', () => ({ default: { verify: argonVerify, hash: vi.fn() } }));

vi.mock('../src/services/role-resolver.js', () => ({
  resolveUserOrgRoles: async () =>
    new Map([
      ['11111111-1111-4111-8111-111111111111', 'member'],
      ['22222222-2222-4222-8222-222222222222', 'member'],
    ]),
}));

vi.mock('../src/services/device-session.service.js', () => ({
  authenticateDeviceToken: vi.fn(async () => authResult.current),
  touchDeviceSession: vi.fn((s: { expires_at: Date }) => new Date(s.expires_at)),
}));

// Every db.select(...) resolves to the user's two memberships; updates no-op.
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
vi.mock('../src/db/index.js', () => ({
  db: {
    select: () =>
      chain([
        { org_id: '11111111-1111-4111-8111-111111111111', is_default: true, joined_at: new Date(2026, 0, 1) },
        { org_id: '22222222-2222-4222-8222-222222222222', is_default: false, joined_at: new Date(2026, 0, 2) },
      ]),
    update: () => chain([]),
  },
  connection: { end: vi.fn() },
}));

const EXPIRES = new Date('2027-01-27T12:00:00.000Z');

function ok(activeOrg: string | null, isSuperuser = false) {
  return {
    ok: true,
    session: {
      id: 'dev_secret',
      device_id: DEVICE_ID,
      expires_at: EXPIRES,
      last_used_at: null,
      active_org_id: activeOrg,
    },
    user: {
      id: USER_ID,
      org_id: HOME_ORG,
      email: 'u@example.com',
      display_name: 'U',
      avatar_url: null,
      timezone: 'UTC',
      is_active: true,
      is_superuser: isSuperuser,
      kind: 'human',
      last_seen_at: new Date(),
    },
  };
}

let app: FastifyInstance;

beforeAll(async () => {
  const { default: authPlugin, requireAuth, requireWebSession } = await import('../src/plugins/auth.js');
  app = Fastify();
  await app.register(cookie);
  await app.register(authPlugin);
  app.get('/whoami', { preHandler: [requireAuth] }, async (request) => ({
    user: request.user,
    authMethod: request.authMethod,
    deviceId: request.deviceSession?.device_id,
  }));
  app.post('/mint-key', { preHandler: [requireAuth, requireWebSession] }, async () => ({ ok: true }));
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

const bearer = { authorization: `Bearer ${TOKEN}` };

describe('device token auth (Bam api)', () => {
  it('authenticates a live token, with the expiry header', async () => {
    authResult.current = ok(null);
    const res = await app.inject({ method: 'GET', url: '/whoami', headers: bearer });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.authMethod).toBe('device');
    expect(body.deviceId).toBe(DEVICE_ID);
    expect(body.user.id).toBe(USER_ID);
    expect(body.user.active_org_id).toBe(HOME_ORG);
    expect(res.headers['x-session-expires-at']).toBe(EXPIRES.toISOString());
  });

  it("uses the device session's active org (switch-org)", async () => {
    authResult.current = ok(OTHER_ORG);
    const res = await app.inject({ method: 'GET', url: '/whoami', headers: bearer });
    expect(res.json().user.active_org_id).toBe(OTHER_ORG);
  });

  it('honours X-Org-Id for an org the user belongs to', async () => {
    authResult.current = ok(null);
    const res = await app.inject({
      method: 'GET',
      url: '/whoami',
      headers: { ...bearer, 'x-org-id': OTHER_ORG },
    });
    expect(res.json().user.active_org_id).toBe(OTHER_ORG);
  });

  it('strips platform SuperUser powers from a device session', async () => {
    authResult.current = ok(null, true);
    const res = await app.inject({ method: 'GET', url: '/whoami', headers: bearer });
    expect(res.json().user.is_superuser).toBe(false);
  });

  it('never sends a device token down the API-key path', async () => {
    authResult.current = ok(null);
    argonVerify.mockClear();
    await app.inject({ method: 'GET', url: '/whoami', headers: bearer });
    expect(argonVerify).not.toHaveBeenCalled();
  });

  it('refuses web-only actions from a device session', async () => {
    authResult.current = ok(null);
    const res = await app.inject({ method: 'POST', url: '/mint-key', headers: bearer });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('DEVICE_SESSION_NOT_ALLOWED');
  });

  it.each(['SESSION_EXPIRED', 'SESSION_REVOKED', 'INVALID_TOKEN', 'ACCOUNT_DISABLED'])(
    'returns 401 %s for a refused token',
    async (code) => {
      authResult.current = { ok: false, code };
      const res = await app.inject({ method: 'GET', url: '/whoami', headers: bearer });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe(code);
      expect(res.headers['x-session-expires-at']).toBeUndefined();
    },
  );

  it('still returns UNAUTHORIZED with no credentials', async () => {
    const res = await app.inject({ method: 'GET', url: '/whoami' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHORIZED');
  });

  // Runs last: the failure limiter is per process and per IP.
  it('throttles an IP after 60 refused device tokens in a minute', async () => {
    authResult.current = { ok: false, code: 'INVALID_TOKEN' };
    let last = 0;
    for (let i = 0; i < 61; i++) {
      last = (await app.inject({ method: 'GET', url: '/whoami', headers: bearer })).statusCode;
    }
    expect(last).toBe(429);
  });
});
