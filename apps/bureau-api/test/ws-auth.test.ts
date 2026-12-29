import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';

// Bureau /bureau/ws with the REAL auth plugin in front of it, as in
// production: the plugin's preHandler runs on the upgrade before the socket
// handler (#518). Covers the REST org order on the socket (X-Org-Id, then the
// session's active org, then the default), device (bbs_) Bearer sockets, the
// contract close codes and the periodic device recheck. Presence and bring
// state are stubbed; the org the socket acts in is what it opens its
// presence session with.

vi.mock('../src/env.js', () => ({ env: { REDIS_URL: 'redis://localhost:6379' } }));
vi.mock('ioredis', () => ({
  default: class {
    async connect() {}
    async subscribe() {}
    async unsubscribe() {}
    on() {}
    async quit() {
      state.subscriberQuits += 1;
    }
  },
}));
vi.mock('argon2', () => ({ default: { verify: vi.fn(), hash: vi.fn() } }));
vi.mock('@bigbluebam/shared', async (orig) => ({
  ...(await orig<typeof import('@bigbluebam/shared')>()),
  DEVICE_SOCKET_RECHECK_MS: 60,
  WS_EARLY_FRAME_LIMIT: 3,
}));

const { state, createSession, endSession } = vi.hoisted(() => ({
  state: {
    executeQueue: [] as unknown[][],
    sessionOrg: null as string | null,
    selectDelayMs: 0,
    memberships: [] as { org_id: string; role: string; is_default: boolean; joined_at: Date }[],
    subscriberQuits: 0,
  },
  createSession: vi.fn(async () => {}),
  endSession: vi.fn(async () => null),
}));
vi.mock('../src/services/presence.service.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/presence.service.js')>()),
  createSession,
  endSession,
}));
vi.mock('../src/services/presence-publisher.service.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/presence-publisher.service.js')>()),
  mirrorPresenceToShared: vi.fn(async () => {}),
}));
vi.mock('../src/lib/bring-state.js', async (orig) => ({
  ...(await orig<typeof import('../src/lib/bring-state.js')>()),
  touchBring: vi.fn(async () => {}),
  getLeader: vi.fn(async () => null),
  getFollowers: vi.fn(async () => []),
}));

const HOME_ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const STRANGER_ORG = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const TOKEN = `bbs_${'J'.repeat(43)}`;

const baseMemberships = () => [
  { org_id: HOME_ORG, role: 'member', is_default: true, joined_at: new Date(2026, 0, 1) },
  { org_id: OTHER_ORG, role: 'member', is_default: false, joined_at: new Date(2026, 0, 2) },
];

function cookieRow() {
  return {
    session: { id: 'web', expires_at: new Date(Date.now() + 3_600_000), active_org_id: state.sessionOrg },
    user: {
      id: USER_ID,
      org_id: HOME_ORG,
      email: 'u@example.com',
      display_name: 'U',
      avatar_url: null,
      timezone: 'UTC',
      is_active: true,
      is_superuser: false,
    },
  };
}

// Selects: a session-shaped row for session lookups (.limit), the
// memberships for the org query (awaited off .where), and an empty result
// for anything else ending in .limit.
function chain(kind: 'session' | 'other') {
  const c = Object.assign(Promise.resolve(state.memberships), {
    from: () => c,
    innerJoin: () => c,
    leftJoin: () => c,
    where: () => c,
    set: () => c,
    limit: async () => {
      if (kind !== 'session') return [];
      await new Promise((r) => setTimeout(r, state.selectDelayMs));
      return [cookieRow()];
    },
  });
  return c;
}
vi.mock('../src/db/index.js', () => ({
  db: {
    select: (cols?: Record<string, unknown>) => chain(cols && 'session' in cols ? 'session' : 'other'),
    update: () => chain('other'),
    execute: () => Promise.resolve(state.executeQueue.shift() ?? []),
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

// fastify.redis: any command resolves to null.
const redisStub = new Proxy({}, { get: () => async () => null });

let app: FastifyInstance;

beforeEach(async () => {
  state.executeQueue.length = 0;
  state.sessionOrg = null;
  state.selectDelayMs = 0;
  state.memberships = baseMemberships();
  createSession.mockClear();
  const { default: authPlugin } = await import('../src/plugins/auth.js');
  const { default: wsRoutes } = await import('../src/routes/ws.routes.js');
  app = Fastify();
  app.decorate('redis', redisStub as never);
  await app.register(cookie);
  await app.register(websocket);
  await app.register(authPlugin);
  await app.register(wsRoutes);
  await app.ready();
});

afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});

type Frame = { type: string; data?: Record<string, unknown> };

async function open(headers: Record<string, string>, onOpenSend?: unknown[]) {
  const frames: Frame[] = [];
  let close: { code: number; reason: string } | undefined;
  const ws = await app.injectWS('/bureau/ws', { headers }, {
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

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const web = { cookie: 'session=web' };
const bearer = { authorization: `Bearer ${TOKEN}` };

function sessionOrg(): string | undefined {
  const args = createSession.mock.calls[0] as unknown as [unknown, { orgId: string }] | undefined;
  return args?.[1].orgId;
}

describe('Bureau /bureau/ws auth (#518)', () => {
  it("connects a cookie session in the session's active org, not the default", async () => {
    state.sessionOrg = OTHER_ORG;
    const s = await open(web);
    expect((await s.next('connected')).data?.user_id).toBe(USER_ID);
    expect(sessionOrg()).toBe(OTHER_ORG);
    s.ws.terminate();
  });

  it('connects a cookie session with no session org in the default membership', async () => {
    const s = await open(web);
    await s.next('connected');
    expect(sessionOrg()).toBe(HOME_ORG);
    s.ws.terminate();
  });

  it("connects a device token in the device session's active org", async () => {
    state.executeQueue.push([deviceRow({ active_org_id: OTHER_ORG })]);
    const s = await open(bearer);
    expect((await s.next('connected')).data?.user_id).toBe(USER_ID);
    expect(sessionOrg()).toBe(OTHER_ORG);
    s.ws.terminate();
  });

  it('closes 4001 with the device code for a refused token', async () => {
    state.executeQueue.push([], [{ expires_at: new Date(Date.now() + 3_600_000) }]);
    const s = await open(bearer);
    expect(await s.closed()).toEqual({ code: 4001, reason: 'SESSION_REVOKED' });
  });

  it('closes 4001 Unauthorized with no credential', async () => {
    const s = await open({});
    expect(await s.closed()).toEqual({ code: 4001, reason: 'Unauthorized' });
  });

  it('closes 4003 NOT_A_MEMBER (not an HTTP 403) for a non-member X-Org-Id on a cookie session', async () => {
    const s = await open({ ...web, 'x-org-id': STRANGER_ORG });
    expect(await s.closed()).toEqual({ code: 4003, reason: 'NOT_A_MEMBER' });
  });

  it('closes 4003 NOT_A_MEMBER for a device token too', async () => {
    state.executeQueue.push([deviceRow()]);
    const s = await open({ ...bearer, 'x-org-id': STRANGER_ORG });
    expect(await s.closed()).toEqual({ code: 4003, reason: 'NOT_A_MEMBER' });
  });

  it('closes a device socket whose session is revoked while connected', async () => {
    state.executeQueue.push([deviceRow()]); // upgrade
    const s = await open(bearer);
    await s.next('connected');
    state.executeQueue.push([], [{ expires_at: new Date(Date.now() + 3_600_000) }]); // recheck
    expect(await s.closed()).toEqual({ code: 4001, reason: 'SESSION_REVOKED' });
  });

  it('closes 4029 RATE_LIMITED (not an HTTP 429) when the IP is over the device-token cap', async () => {
    const { deviceAuthFailures } = await import('../src/lib/device-auth.js');
    const blocked = vi.spyOn(deviceAuthFailures, 'isBlocked').mockReturnValue(true);
    try {
      const s = await open(bearer);
      expect(await s.closed()).toEqual({ code: 4029, reason: 'RATE_LIMITED' });
    } finally {
      blocked.mockRestore();
    }
  });

  it('connects a cookie session whose session org is no longer a membership in the default', async () => {
    state.sessionOrg = STRANGER_ORG;
    const s = await open(web);
    await s.next('connected');
    expect(sessionOrg()).toBe(HOME_ORG);
    s.ws.terminate();
  });

  it('closes 4029 when more frames than WS_EARLY_FRAME_LIMIT arrive before it is ready', async () => {
    state.selectDelayMs = 150; // slow session lookup: the frames land mid-auth
    const s = await open(web, [1, 2, 3, 4, 5].map(() => ({ type: 'heartbeat' })));
    expect(await s.closed()).toEqual({ code: 4029, reason: 'Rate limit exceeded' });
    expect(createSession).not.toHaveBeenCalled();
  });

  it('never handles frames sent on a socket it refuses', async () => {
    const s = await open({}, [{ type: 'bogus' }]);
    expect(await s.closed()).toEqual({ code: 4001, reason: 'Unauthorized' });
    await new Promise((r) => setTimeout(r, 50));
    // A handled frame of an unknown type would be answered with an error frame.
    expect(s.frames).toEqual([]);
  });

  it('ends the presence session and the subscriber when the client leaves during setup', async () => {
    let release: () => void = () => {};
    createSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    endSession.mockClear();
    state.subscriberQuits = 0;
    const s = await open(web);
    await until(() => createSession.mock.calls.length > 0, 'createSession');
    const args = createSession.mock.calls[0] as unknown as [unknown, { sessionId: string }];
    const sessionId = args[1].sessionId;
    s.ws.terminate();
    await new Promise((r) => setTimeout(r, 50)); // the server sees the close
    release();
    await until(
      () => endSession.mock.calls.some((c) => (c as unknown[])[1] === sessionId),
      'endSession for this socket',
    );
    await until(() => state.subscriberQuits > 0, 'subscriber.quit');
  });

  it('closes a device socket 4003 at the next recheck once its membership is removed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    state.executeQueue.push([deviceRow({ active_org_id: OTHER_ORG })]); // upgrade
    const s = await open(bearer);
    await s.next('connected');
    expect(sessionOrg()).toBe(OTHER_ORG);
    state.memberships = state.memberships.filter((m) => m.org_id !== OTHER_ORG);
    state.executeQueue.push([deviceRow({ active_org_id: OTHER_ORG })]); // recheck: session still valid
    await vi.advanceTimersByTimeAsync(60);
    expect(await s.closed()).toEqual({ code: 4003, reason: 'NOT_A_MEMBER' });
  });

  it('closes a device socket 4012 RECONNECT (ROLE_CHANGED), not 4003, at the next recheck once its role changes', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    state.executeQueue.push([deviceRow({ active_org_id: OTHER_ORG })]); // upgrade
    const s = await open(bearer);
    await s.next('connected');
    state.memberships = state.memberships.map((m) => (m.org_id === OTHER_ORG ? { ...m, role: 'viewer' } : m));
    state.executeQueue.push([deviceRow({ active_org_id: OTHER_ORG })]); // recheck
    await vi.advanceTimersByTimeAsync(60);
    expect(await s.closed()).toEqual({ code: 4012, reason: 'ROLE_CHANGED' });
  });
});
