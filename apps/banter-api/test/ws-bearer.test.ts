import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';

// Banter /ws with the REAL auth plugin in front of it, as in production: the
// plugin's preHandler runs on the upgrade before the socket handler. Covers
// device (bbs_) Bearer sockets, the contract close codes, the early-frame
// buffer, ping/pong and the periodic device-session recheck.

vi.mock('../src/env.js', () => ({ env: { REDIS_URL: 'redis://localhost:6379' } }));
vi.mock('ioredis', () => ({
  default: class {
    async connect() {}
    async subscribe() {}
    on() {}
    async quit() {}
  },
}));
vi.mock('argon2', () => ({ default: { verify: vi.fn(), hash: vi.fn() } }));
vi.mock('@bigbluebam/shared', async (orig) => ({
  ...(await orig<typeof import('@bigbluebam/shared')>()),
  DEVICE_SOCKET_RECHECK_MS: 60,
}));
const { presence } = vi.hoisted(() => ({
  presence: {
    touchActivity: vi.fn(async () => undefined),
    setExplicitPresence: vi.fn(async (user_id: string, b: { status?: string }) => ({ user_id, status: b.status })),
    getPresenceView: vi.fn(async (user_id: string) => ({ user_id, status: 'online' })),
    getPresenceViews: vi.fn(async () => new Map()),
    listChannelPresence: vi.fn(async () => []),
    sharingOrgWith: vi.fn(async () => []),
  },
}));
vi.mock('../src/services/presence.service.js', () => presence);

const HOME_ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const STRANGER_ORG = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const CHANNEL_ID = '55555555-5555-4555-8555-555555555555';
const TOKEN = `bbs_${'D'.repeat(43)}`;

const { executeQueue, selectDelayMs } = vi.hoisted(() => ({
  executeQueue: [] as unknown[][],
  selectDelayMs: { current: 0 },
}));

const memberships = [
  { org_id: '11111111-1111-4111-8111-111111111111', role: 'member', is_default: true, joined_at: new Date(2026, 0, 1) },
  { org_id: '22222222-2222-4222-8222-222222222222', role: 'member', is_default: false, joined_at: new Date(2026, 0, 2) },
];
const cookieSession = [
  {
    session: { id: 'web', expires_at: new Date(Date.now() + 3_600_000), active_org_id: null },
    user: {
      id: '44444444-4444-4444-8444-444444444444',
      org_id: '11111111-1111-4111-8111-111111111111',
      email: 'u@example.com',
      display_name: 'U',
      avatar_url: null,
      timezone: 'UTC',
      is_active: true,
      is_superuser: false,
    },
  },
];

// Selects: a session-shaped row for session lookups (.limit), the
// memberships for the org query (awaited), a truthy row for channel checks.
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
      return [{ id: CHANNEL_ID }];
    },
  });
  return c;
}
vi.mock('../src/db/index.js', () => ({
  db: {
    select: (cols?: Record<string, unknown>) => chain(cols && 'session' in cols ? 'session' : 'other'),
    update: () => chain('other'),
    execute: () => Promise.resolve(executeQueue.shift() ?? []),
  },
  connection: { end: vi.fn() },
}));

function deviceRow(over: Record<string, unknown> = {}) {
  return {
    id: 'dev_secret',
    device_id: '66666666-6666-4666-8666-666666666666',
    expires_at: new Date(Date.now() + 30 * 24 * 3600_000 - 60_000),
    last_used_at: new Date(),
    active_org_id: null,
    user_id: USER_ID,
    org_id: HOME_ORG,
    email: 'u@example.com',
    display_name: 'U',
    avatar_url: null,
    timezone: 'UTC',
    is_active: true,
    is_superuser: false,
    ...over,
  };
}

let app: FastifyInstance;

beforeEach(async () => {
  executeQueue.length = 0;
  selectDelayMs.current = 0;
  for (const f of Object.values(presence)) f.mockClear();
  const { default: authPlugin } = await import('../src/plugins/auth.js');
  const { default: websocketHandler } = await import('../src/ws/handler.js');
  app = Fastify();
  app.decorate('redis', { setex: vi.fn(), del: vi.fn() } as never);
  await app.register(cookie);
  await app.register(websocket);
  await app.register(authPlugin);
  await app.register(websocketHandler);
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

type Frame = { type: string; data?: Record<string, unknown> };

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

describe('Banter /ws with Bearer device tokens', () => {
  it('connects with a device token in the default org', async () => {
    executeQueue.push([deviceRow()]);
    const s = await open(bearer);
    expect((await s.next('connected')).data).toMatchObject({ user_id: USER_ID, org_id: HOME_ORG });
    s.ws.terminate();
  });

  it("follows the device session's active org", async () => {
    executeQueue.push([deviceRow({ active_org_id: OTHER_ORG })]);
    const s = await open(bearer);
    expect((await s.next('connected')).data?.org_id).toBe(OTHER_ORG);
    s.ws.terminate();
  });

  it('closes 4001 with the device code for a refused token', async () => {
    executeQueue.push([], [{ expires_at: new Date(Date.now() + 3_600_000) }]);
    const s = await open(bearer);
    expect(await s.closed()).toEqual({ code: 4001, reason: 'SESSION_REVOKED' });
  });

  it('closes 4001 Unauthorized with no credential', async () => {
    const s = await open({});
    expect(await s.closed()).toEqual({ code: 4001, reason: 'Unauthorized' });
  });

  it('closes 4003 NOT_A_MEMBER (not an HTTP 403) for a non-member X-Org-Id', async () => {
    executeQueue.push([deviceRow()]);
    const s = await open({ ...bearer, 'x-org-id': STRANGER_ORG });
    expect(await s.closed()).toEqual({ code: 4003, reason: 'NOT_A_MEMBER' });
  });

  it('closes 4003 NOT_A_MEMBER for a cookie session too', async () => {
    const s = await open({ cookie: 'session=web', 'x-org-id': STRANGER_ORG });
    expect(await s.closed()).toEqual({ code: 4003, reason: 'NOT_A_MEMBER' });
  });

  it('answers ping with pong', async () => {
    executeQueue.push([deviceRow()]);
    const s = await open(bearer);
    await s.next('connected');
    s.ws.send(JSON.stringify({ type: 'ping' }));
    expect((await s.next('pong')).type).toBe('pong');
    s.ws.terminate();
  });

  it('handles a subscribe sent before auth finished, after connected', async () => {
    selectDelayMs.current = 150; // slow session lookup: the frame lands mid-auth
    const s = await open({ cookie: 'session=web' }, [
      { type: 'subscribe', room: `banter:channel:${CHANNEL_ID}` },
    ]);
    const sub = await s.next('subscribed');
    expect(sub.data?.room).toBe(`banter:channel:${CHANNEL_ID}`);
    const types = s.frames.map((f) => f.type);
    expect(types.indexOf('connected')).toBeLessThan(types.indexOf('subscribed'));
    s.ws.terminate();
  });

  it('closes 4029 when more frames arrive during auth than the early queue holds', async () => {
    selectDelayMs.current = 300; // slow session lookup
    const flood = Array.from({ length: 101 }, () => ({ type: 'ping' }));
    const s = await open({ cookie: 'session=web' }, flood);
    expect(await s.closed()).toEqual({ code: 4029, reason: 'Rate limit exceeded' });
  });

  it('records activity on connect, and a status-less presence.update is a heartbeat', async () => {
    executeQueue.push([deviceRow()]);
    const s = await open(bearer);
    await s.next('connected');
    expect(presence.touchActivity).toHaveBeenCalledWith(USER_ID);
    presence.touchActivity.mockClear();
    s.ws.send(JSON.stringify({ type: 'presence.update' }));
    s.ws.send(JSON.stringify({ type: 'ping' }));
    await s.next('pong'); // frames are handled in order
    expect(presence.touchActivity).toHaveBeenCalledWith(USER_ID);
    expect(presence.setExplicitPresence).not.toHaveBeenCalled();
    s.ws.terminate();
  });

  it('a presence.update with a status sets it; a bad one gets an error frame', async () => {
    executeQueue.push([deviceRow()]);
    const s = await open(bearer);
    await s.next('connected');
    s.ws.send(JSON.stringify({ type: 'presence.update', status: 'dnd' }));
    s.ws.send(JSON.stringify({ type: 'presence.update', status: 'busy' }));
    const err = await s.next('error');
    expect(err.data).toMatchObject({ code: 'VALIDATION_ERROR', frame: 'presence.update' });
    expect(presence.setExplicitPresence).toHaveBeenCalledTimes(1);
    expect(presence.setExplicitPresence).toHaveBeenCalledWith(USER_ID, { status: 'dnd' });
    s.ws.terminate();
  });

  it('closes a device socket whose session is revoked while connected', async () => {
    executeQueue.push([deviceRow()]); // upgrade
    const s = await open(bearer);
    await s.next('connected');
    executeQueue.push([], [{ expires_at: new Date(Date.now() + 3_600_000) }]); // recheck
    expect(await s.closed()).toEqual({ code: 4001, reason: 'SESSION_REVOKED' });
  });
});
