import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';

// Bam /ws with the REAL auth plugin in front of it, as in production: the
// plugin's preHandler runs on the upgrade before the socket handler. Covers
// device (bbs_) Bearer sockets, the contract close codes, the early-frame
// buffer and the periodic device-session recheck.

vi.mock('../src/env.js', () => ({
  env: { REDIS_URL: 'redis://localhost:6379', CORS_ORIGIN: 'http://localhost:3000' },
}));
vi.mock('ioredis', () => ({
  default: class {
    async connect() {}
    async subscribe() {}
    async unsubscribe() {}
    on() {}
    async publish() {}
    async quit() {}
  },
}));
vi.mock('argon2', () => ({ default: { verify: vi.fn(), hash: vi.fn() } }));
vi.mock('@bigbluebam/shared', async (orig) => ({
  ...(await orig<typeof import('@bigbluebam/shared')>()),
  DEVICE_SOCKET_RECHECK_MS: 60,
}));

const HOME_ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const STRANGER_ORG = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const PROJECT_ID = '55555555-5555-4555-8555-555555555555';
const TOKEN = `bbs_${'E'.repeat(43)}`;

const { deviceResults, selectDelayMs } = vi.hoisted(() => ({
  deviceResults: [] as unknown[],
  selectDelayMs: { current: 0 },
}));

vi.mock('../src/services/role-resolver.js', () => ({
  resolveUserOrgRoles: async () =>
    new Map([
      ['11111111-1111-4111-8111-111111111111', 'member'],
      ['22222222-2222-4222-8222-222222222222', 'member'],
    ]),
}));
vi.mock('../src/services/device-session.service.js', () => ({
  authenticateDeviceToken: vi.fn(async () => deviceResults.shift() ?? { ok: false, code: 'INVALID_TOKEN' }),
  touchDeviceSession: vi.fn((s: { expires_at: Date }) => new Date(s.expires_at)),
}));

const user = {
  id: USER_ID,
  org_id: HOME_ORG,
  email: 'u@example.com',
  display_name: 'U',
  avatar_url: null,
  timezone: 'UTC',
  is_active: true,
  is_superuser: false,
  kind: 'human',
  last_seen_at: new Date(),
};
const cookieSession = [
  {
    session: { id: 'web', expires_at: new Date(Date.now() + 3_600_000), active_org_id: null, last_used_at: new Date() },
    user,
  },
];
const memberships = [
  { org_id: HOME_ORG, is_default: true, joined_at: new Date(2026, 0, 1) },
  { org_id: OTHER_ORG, is_default: false, joined_at: new Date(2026, 0, 2) },
];

// Awaited directly it is the membership query; ending in .limit() it is a
// session lookup (delayed when selectDelayMs is set) or a project check.
function chain(kind: 'session' | 'other') {
  const c = Object.assign(Promise.resolve(memberships), {
    from: () => c,
    innerJoin: () => c,
    leftJoin: () => c,
    where: () => c,
    set: () => c,
    limit: async () => {
      if (kind === 'session') {
        await new Promise((r) => setTimeout(r, selectDelayMs.current));
        return cookieSession;
      }
      return [{ org_id: OTHER_ORG, id: 'pm1' }];
    },
  });
  return c;
}
vi.mock('../src/db/index.js', () => ({
  db: {
    select: (cols?: Record<string, unknown>) => chain(cols && 'session' in cols ? 'session' : 'other'),
    update: () => chain('other'),
  },
  connection: { end: vi.fn() },
}));

function deviceOk(activeOrg: string | null = null) {
  return {
    ok: true,
    session: {
      id: 'dev_secret',
      device_id: '66666666-6666-4666-8666-666666666666',
      expires_at: new Date(Date.now() + 30 * 24 * 3600_000),
      last_used_at: new Date(),
      active_org_id: activeOrg,
    },
    user,
  };
}

let app: FastifyInstance;

beforeEach(async () => {
  deviceResults.length = 0;
  selectDelayMs.current = 0;
  const { default: authPlugin } = await import('../src/plugins/auth.js');
  const { default: websocketPlugin } = await import('../src/plugins/websocket.js');
  app = Fastify();
  await app.register(cookie);
  await app.register(websocket);
  await app.register(fp(async () => {}, { name: 'redis' }));
  await app.register(authPlugin);
  await app.register(websocketPlugin);
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

type Frame = Record<string, unknown> & { type: string };

async function open(headers: Record<string, string>, onOpenSend?: unknown[]) {
  const frames: Frame[] = [];
  let close: { code: number; reason: string } | undefined;
  const ws = await app.injectWS('/ws', { headers }, {
    onInit(socket) {
      socket.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
      socket.on('close', (code, reason) => {
        close = { code, reason: reason.toString() };
      });
    },
    onOpen(socket) {
      for (const m of onOpenSend ?? []) socket.send(JSON.stringify(m));
    },
  });
  const wait = async <T>(get: () => T | undefined, what: string): Promise<T> => {
    for (let i = 0; i < 200; i++) {
      const v = get();
      if (v !== undefined) return v;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out waiting for ${what}; frames ${JSON.stringify(frames)} close ${JSON.stringify(close)}`);
  };
  return {
    ws,
    frames,
    next: (type: string) => wait(() => frames.find((f) => f.type === type), type),
    closed: () => wait(() => close, 'close'),
  };
}

const bearer = { authorization: `Bearer ${TOKEN}` };

describe('Bam /ws with Bearer device tokens', () => {
  it('connects with a device token and subscribes to a project in its active org', async () => {
    deviceResults.push(deviceOk(OTHER_ORG));
    const s = await open(bearer);
    expect((await s.next('connected')).orgId).toBe(OTHER_ORG);
    s.ws.send(JSON.stringify({ type: 'subscribe', room: `project:${PROJECT_ID}` }));
    expect((await s.next('subscribed')).room).toBe(`project:${PROJECT_ID}`);
    s.ws.terminate();
  });

  it('closes 4001 with the device code for a refused token', async () => {
    deviceResults.push({ ok: false, code: 'SESSION_EXPIRED' });
    const s = await open(bearer);
    expect(await s.closed()).toEqual({ code: 4001, reason: 'SESSION_EXPIRED' });
  });

  it('closes 4003 NOT_A_MEMBER (not an HTTP 403) for a non-member X-Org-Id', async () => {
    deviceResults.push(deviceOk());
    const s = await open({ ...bearer, 'x-org-id': STRANGER_ORG });
    expect(await s.closed()).toEqual({ code: 4003, reason: 'NOT_A_MEMBER' });
  });

  it('closes 4003 NOT_A_MEMBER for a cookie session too', async () => {
    const s = await open({ cookie: 'session=web', 'x-org-id': STRANGER_ORG });
    expect(await s.closed()).toEqual({ code: 4003, reason: 'NOT_A_MEMBER' });
  });

  it('handles a frame sent before auth finished, after connected', async () => {
    selectDelayMs.current = 150; // slow session lookup: the frame lands mid-auth
    const s = await open({ cookie: 'session=web' }, [{ type: 'ping' }]);
    await s.next('pong');
    const types = s.frames.map((f) => f.type);
    expect(types.indexOf('connected')).toBeLessThan(types.indexOf('pong'));
    s.ws.terminate();
  });

  it('closes a device socket whose session is revoked while connected', async () => {
    deviceResults.push(deviceOk()); // upgrade
    const s = await open(bearer);
    await s.next('connected');
    deviceResults.push({ ok: false, code: 'SESSION_REVOKED' }); // recheck
    expect(await s.closed()).toEqual({ code: 4001, reason: 'SESSION_REVOKED' });
  });
});
