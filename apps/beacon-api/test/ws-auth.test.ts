import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';

// Beacon /ws (Yjs co-editing) with the REAL auth plugin in front of it, as in
// production: the plugin's preHandler runs on the upgrade before the socket
// handler (#518). Covers the REST org order on the socket (X-Org-Id, then the
// session's active org, then the default), device (bbs_) Bearer sockets, the
// contract close codes, the early-frame buffer and the device recheck.

// Mutable so the read-permission cases below can switch enforcement on.
const envState = vi.hoisted(() => ({ env: { REDIS_URL: 'redis://localhost:6379' } as Record<string, unknown> }));
vi.mock('../src/env.js', () => envState);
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
  WS_EARLY_FRAME_LIMIT: 3,
}));
vi.mock('../src/services/yjs-persistence.service.js', () => ({
  loadYjsState: vi.fn(async () => null),
  debounceYjsUpdate: vi.fn(),
  flushAllPendingYjsWrites: vi.fn(async () => 0),
}));

const { state, access } = vi.hoisted(() => ({
  state: {
    executeQueue: [] as unknown[][],
    selectDelayMs: 0,
    sessionOrg: null as string | null,
    memberships: [] as { org_id: string; role: string; is_default: boolean; joined_at: Date }[],
  },
  access: vi.fn(),
}));
vi.mock('../src/ws/auth.js', () => ({ checkBeaconAccessForWs: access }));

const HOME_ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const STRANGER_ORG = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const BEACON_ID = '77777777-7777-4777-8777-777777777777';
const TOKEN = `bbs_${'G'.repeat(43)}`;

const baseMemberships = () => [
  { org_id: HOME_ORG, role: 'member', is_default: true, joined_at: new Date(2026, 0, 1) },
  { org_id: OTHER_ORG, role: 'admin', is_default: false, joined_at: new Date(2026, 0, 2) },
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
// for anything else ending in .limit (the entry seed lookup).
function chain(kind: 'session' | 'other') {
  const c = Object.assign(Promise.resolve(state.memberships), {
    from: () => c,
    innerJoin: () => c,
    leftJoin: () => c,
    where: () => c,
    set: () => c,
    limit: async () => {
      if (kind === 'session') {
        await new Promise((r) => setTimeout(r, state.selectDelayMs));
        return [cookieRow()];
      }
      return [];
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

let app: FastifyInstance;

beforeEach(async () => {
  state.executeQueue.length = 0;
  state.selectDelayMs = 0;
  state.sessionOrg = null;
  state.memberships = baseMemberships();
  access.mockReset();
  // The access check resolves an id or slug and returns the beacon's UUID;
  // every test dials by UUID, so it is the requested id.
  access.mockImplementation(async (ref: string) => ({ hasAccess: true, canEdit: true, beaconId: ref }));
  const { default: authPlugin } = await import('../src/plugins/auth.js');
  const { default: websocketHandler } = await import('../src/ws/handler.js');
  app = Fastify();
  app.decorate('redis', { publish: vi.fn(async () => 0) } as never);
  await app.register(cookie);
  await app.register(websocket);
  await app.register(authPlugin);
  await app.register(websocketHandler);
  await app.ready();
});

afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});

// [message type, sub type] of each binary frame the server sent.
type Frame = [number, number];

function clientSyncStep1(): Buffer {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 0); // MSG_SYNC
  syncProtocol.writeSyncStep1(enc, new Y.Doc());
  return Buffer.from(encoding.toUint8Array(enc));
}

async function open(headers: Record<string, string>, onOpenSend?: Buffer[], beaconId = BEACON_ID) {
  const frames: Frame[] = [];
  let close: { code: number; reason: string } | undefined;
  // The handler parses request.url against request.hostname: send a Host.
  const ws = await app.injectWS(`/ws/${beaconId}`, { headers: { host: 'localhost', ...headers } }, {
    onInit(socket) {
      socket.on('message', (raw) => {
        const d = decoding.createDecoder(new Uint8Array(raw as Buffer));
        const type = decoding.readVarUint(d);
        frames.push([type, decoding.hasContent(d) ? decoding.readVarUint(d) : -1]);
      });
      socket.on('close', (code, reason) => {
        close = { code, reason: reason.toString() };
      });
    },
    onOpen(socket) {
      for (const m of onOpenSend ?? []) socket.send(m);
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
    /** The server's opening sync-step-1: the room was joined. */
    joined: () => wait(() => frames.find(([t, s]) => t === 0 && s === 0), 'sync step 1'),
    /** A sync-step-2 reply, which only answers a client's sync-step-1. */
    step2: () => wait(() => frames.find(([t, s]) => t === 0 && s === 1), 'sync step 2'),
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

describe('Beacon /ws auth (#518)', () => {
  it("joins a cookie session in the session's active org, with that org's role", async () => {
    state.sessionOrg = OTHER_ORG;
    const s = await open(web);
    await s.joined();
    expect(access).toHaveBeenCalledWith(BEACON_ID, USER_ID, OTHER_ORG, 'admin', false);
    s.ws.terminate();
  });

  it('joins a cookie session with no session org in the default membership', async () => {
    const s = await open(web);
    await s.joined();
    expect(access).toHaveBeenCalledWith(BEACON_ID, USER_ID, HOME_ORG, 'member', false);
    s.ws.terminate();
  });

  it("joins a device token in the device session's active org", async () => {
    state.executeQueue.push([deviceRow({ active_org_id: OTHER_ORG })]);
    const s = await open(bearer);
    await s.joined();
    expect(access).toHaveBeenCalledWith(BEACON_ID, USER_ID, OTHER_ORG, 'admin', false);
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

  it("answers a sync-step-1 sent before auth finished", async () => {
    state.selectDelayMs = 150; // slow session lookup: the frame lands mid-auth
    const s = await open(web, [clientSyncStep1()]);
    await s.step2();
    s.ws.terminate();
  });

  it('closes a device socket whose session is revoked while connected', async () => {
    state.executeQueue.push([deviceRow()]); // upgrade
    const s = await open(bearer);
    await s.joined();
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

  it('joins a cookie session whose session org is no longer a membership in the default', async () => {
    state.sessionOrg = STRANGER_ORG;
    const s = await open(web);
    await s.joined();
    expect(access).toHaveBeenCalledWith(BEACON_ID, USER_ID, HOME_ORG, 'member', false);
    s.ws.terminate();
  });

  it('closes 4029 when more frames than WS_EARLY_FRAME_LIMIT arrive before it is ready', async () => {
    state.selectDelayMs = 150; // slow session lookup: the frames land mid-auth
    const s = await open(web, [1, 2, 3, 4, 5].map(() => clientSyncStep1()));
    expect(await s.closed()).toEqual({ code: 4029, reason: 'Rate limit exceeded' });
    expect(access).not.toHaveBeenCalled();
  });

  it('never handles frames sent on a socket it refuses', async () => {
    const s = await open({}, [clientSyncStep1()]);
    expect(await s.closed()).toEqual({ code: 4001, reason: 'Unauthorized' });
    await new Promise((r) => setTimeout(r, 50));
    // Only the Yjs permission-denied frame; no sync reply.
    expect(s.frames).toEqual([[2, 1]]);
  });

  it('does not keep a client that left during the access check in the room', async () => {
    const { loadYjsState } = await import('../src/services/yjs-persistence.service.js');
    const load = vi.mocked(loadYjsState);
    let release: (v: unknown) => void = () => {};
    access.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    // A room no other test uses: injected sockets from earlier tests can
    // linger in the shared one.
    const ROOM = '99999999-9999-4999-8999-999999999999';
    const a = await open(web, [], ROOM);
    await until(() => access.mock.calls.length > 0, 'access check');
    a.ws.close(); // a close frame: the server's socket leaves OPEN at once
    await new Promise((r) => setTimeout(r, 50));
    release({ hasAccess: true, canEdit: true, beaconId: ROOM });
    await new Promise((r) => setTimeout(r, 50)); // A's setup finishes
    const loadsBefore = load.mock.calls.length;
    const b = await open(web, [], ROOM);
    await b.joined();
    // The room has no live client, so B is its first client and loads it.
    expect(load.mock.calls.length).toBe(loadsBefore + 1);
    b.ws.terminate();
  });

  it('closes a device socket 4003 at the next recheck once its membership is removed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    state.executeQueue.push([deviceRow({ active_org_id: OTHER_ORG })]); // upgrade
    const s = await open(bearer);
    await s.joined();
    state.memberships = state.memberships.filter((m) => m.org_id !== OTHER_ORG);
    state.executeQueue.push([deviceRow({ active_org_id: OTHER_ORG })]); // recheck: session still valid
    await vi.advanceTimersByTimeAsync(60);
    expect(await s.closed()).toEqual({ code: 4003, reason: 'NOT_A_MEMBER' });
  });

  it('closes a device socket 4012 RECONNECT (ROLE_CHANGED), not 4003, at the next recheck once its role changes', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    state.executeQueue.push([deviceRow({ active_org_id: OTHER_ORG })]); // upgrade
    const s = await open(bearer);
    await s.joined();
    state.memberships = state.memberships.map((m) => (m.org_id === OTHER_ORG ? { ...m, role: 'viewer' } : m));
    state.executeQueue.push([deviceRow({ active_org_id: OTHER_ORG })]); // recheck
    await vi.advanceTimersByTimeAsync(60);
    expect(await s.closed()).toEqual({ code: 4012, reason: 'ROLE_CHANGED' });
  });
});

// With enforcement on, the socket asks the resolver for the same read id as
// GET /beacons/:id and refuses a role without it (the built-in Guest group)
// with 4003, before any beacon access check or room join.
describe('Beacon /ws enforces the beacon read permission', () => {
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  let decision: 'allow' | 'deny' = 'deny';

  beforeEach(() => {
    Object.assign(envState.env, {
      BBB_PERMISSIONS_ENFORCE: 'on',
      BBB_API_INTERNAL_URL: 'http://api:4000',
      INTERNAL_SERVICE_SECRET: 'x'.repeat(32),
    });
    asked.length = 0;
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      asked.push((JSON.parse(String(init?.body ?? '{}')) as { permission_id: string }).permission_id);
      return new Response(JSON.stringify({ data: { decision } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    delete envState.env.BBB_PERMISSIONS_ENFORCE;
    delete envState.env.BBB_API_INTERNAL_URL;
    delete envState.env.INTERNAL_SERVICE_SECRET;
  });

  it('closes 4003 PERMISSION_DENIED when the role does not hold beacon.beacon.get', async () => {
    decision = 'deny';
    const s = await open(web);
    expect(await s.closed()).toEqual({ code: 4003, reason: 'PERMISSION_DENIED' });
    expect(asked).toEqual(['beacon.beacon.get']);
    expect(access).not.toHaveBeenCalled();
  });

  it('joins when the role holds beacon.beacon.get', async () => {
    decision = 'allow';
    const s = await open(web);
    await s.joined();
    expect(asked).toEqual(['beacon.beacon.get']);
    s.ws.terminate();
  });
});

// In the default posture ('warn', and 'off') the resolver never refuses, so
// the socket holds the same org-viewer floor as GET /beacons/:id
// (requireOrgRole('viewer')): a guest closes 4003 before the resolver is
// asked, and a viewer joins.
describe.each(['warn', 'off'] as const)('Beacon /ws holds the org-viewer floor (BBB_PERMISSIONS_ENFORCE=%s)', (mode) => {
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  const setHomeRole = (role: string) => {
    state.memberships = state.memberships.map((m) => (m.org_id === HOME_ORG ? { ...m, role } : m));
  };

  beforeEach(() => {
    Object.assign(envState.env, {
      BBB_PERMISSIONS_ENFORCE: mode,
      BBB_API_INTERNAL_URL: 'http://api:4000',
      INTERNAL_SERVICE_SECRET: 'x'.repeat(32),
    });
    asked.length = 0;
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      asked.push((JSON.parse(String(init?.body ?? '{}')) as { permission_id: string }).permission_id);
      return new Response(JSON.stringify({ data: { decision: 'allow' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    delete envState.env.BBB_PERMISSIONS_ENFORCE;
    delete envState.env.BBB_API_INTERNAL_URL;
    delete envState.env.INTERNAL_SERVICE_SECRET;
  });

  it('closes a guest socket 4003 PERMISSION_DENIED without asking the resolver', async () => {
    setHomeRole('guest');
    const s = await open(web);
    expect(await s.closed()).toEqual({ code: 4003, reason: 'PERMISSION_DENIED' });
    expect(asked).toEqual([]);
    expect(access).not.toHaveBeenCalled();
  });

  it('lets a viewer socket join', async () => {
    setHomeRole('viewer');
    const s = await open(web);
    await s.joined();
    expect(asked).toEqual(mode === 'off' ? [] : ['beacon.beacon.get']);
    s.ws.terminate();
  });
});
