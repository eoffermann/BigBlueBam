// /bureau/ws `subscribe_floor` only subscribes to a floor that belongs to the
// caller's org and is not archived (the same lookup REST GET /v1/floors/:id
// uses). Any other floor id gets an error frame: no Redis subscription, no
// presence_snapshot, and the caller's session is not stamped onto it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const USER_ID = '22222222-2222-4222-8222-222222222222';
const USER_ORG = '00000000-0000-4000-8000-0000000000b2';
const OTHER_ORG_FLOOR = '33333333-3333-4333-8333-333333333333';
const OWN_FLOOR = '44444444-4444-4444-8444-444444444444';

const h = vi.hoisted(() => {
  const subscribed: string[] = [];
  const limitQueue: unknown[][] = [];
  return { subscribed, limitQueue };
});

vi.mock('../src/env.js', () => ({
  env: { REDIS_URL: 'redis://localhost:6379', NODE_ENV: 'test' },
}));

vi.mock('../src/lib/socket-identity.js', () => ({
  resolveSocketIdentity: async () => ({
    ok: true,
    userId: '22222222-2222-4222-8222-222222222222',
    orgId: '00000000-0000-4000-8000-0000000000b2',
    role: 'member',
    displayName: 'Casey',
    isSuperuser: false,
    deviceToken: null,
  }),
  startSocketRecheck: () => () => {},
}));

vi.mock('../src/db/index.js', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'from', 'innerJoin', 'leftJoin', 'where', 'orderBy', 'insert', 'values', 'update', 'set', 'delete', 'onConflictDoNothing', 'onConflictDoUpdate', 'returning']) {
    chain[m] = () => chain;
  }
  chain.limit = async () => h.limitQueue.shift() ?? [];
  chain.then = (resolve: (v: unknown[]) => void) => resolve([]);
  return { db: chain, connection: { end: async () => {} } };
});

vi.mock('ioredis', () => {
  class FakeRedis {
    on() {
      return this;
    }
    async connect() {}
    async subscribe(...chans: string[]) {
      h.subscribed.push(...chans);
    }
    async unsubscribe() {}
    async quit() {}
    async publish() {
      return 0;
    }
  }
  return { default: FakeRedis };
});

vi.mock('../src/services/presence.service.js', () => ({
  createSession: vi.fn(async () => {}),
  setFloor: vi.fn(async () => {}),
  snapshotFloor: vi.fn(async () => ({
    occupancy: { 'floor-occupant': 'floor-room' },
    roomState: {},
  })),
  endSession: vi.fn(async () => null),
  updateLocation: vi.fn(async () => {}),
  getSession: vi.fn(async () => null),
  setStatus: vi.fn(async () => {}),
}));

vi.mock('../src/services/presence-publisher.service.js', () => ({
  channels: {
    floor: (id: string) => `bureau:floor:${id}`,
    room: (id: string) => `bureau:room:${id}`,
    user: (id: string) => `user:${id}`,
    chat: (org: string, key: string) => `bureau:chat:${org}:${key}`,
    shared: 'bigbluebam:events',
  },
  mirrorPresenceToShared: vi.fn(async () => {}),
  publishChatEvent: vi.fn(async () => {}),
  publishPresenceDelta: vi.fn(async () => {}),
  publishRoomEvent: vi.fn(async () => {}),
  publishUserTarget: vi.fn(async () => {}),
}));

vi.mock('../src/lib/bring-state.js', () => ({
  startFollow: vi.fn(async () => 0),
  stopFollow: vi.fn(async () => {}),
  getFollowers: vi.fn(async () => []),
  getLeader: vi.fn(async () => null),
  endLeaderBrings: vi.fn(async () => {}),
  createRequest: vi.fn(async () => {}),
  takeRequest: vi.fn(async () => null),
  setBringTarget: vi.fn(async () => {}),
  getBringTarget: vi.fn(async () => null),
  touchBring: vi.fn(async () => {}),
  isBringLeaderAlive: vi.fn(async () => false),
}));

vi.mock('../src/lib/bureau-events.js', () => ({
  emitKnockRequested: vi.fn(),
  emitKnockResolved: vi.fn(),
  emitRoomLocked: vi.fn(),
  emitStatusChanged: vi.fn(),
  emitUserEnteredRoom: vi.fn(),
  emitUserLeftRoom: vi.fn(),
}));
vi.mock('../src/services/dnd-check.service.js', () => ({ isUserInDnd: vi.fn(async () => false) }));
vi.mock('../src/services/ring.service.js', () => ({ takeRingRecord: vi.fn(async () => null) }));
vi.mock('../src/services/calling-settings.service.js', () => ({
  getCallingConfig: vi.fn(async () => ({ enabled: false })),
}));
vi.mock('../src/services/chat.service.js', () => ({
  ROOM_KEY_RE: /^[a-zA-Z0-9_:-]{1,160}$/,
  MAX_BODY_LENGTH: 4000,
  upsertRoom: vi.fn(async () => {}),
  recordParticipant: vi.fn(async () => {}),
  listRecentMessages: vi.fn(async () => []),
  insertMessage: vi.fn(async () => ({})),
}));
vi.mock('../src/services/summon.service.js', () => ({
  fanOutSummon: vi.fn(),
  grantAccessAndSummon: vi.fn(),
  planSummon: vi.fn(),
  recordSummon: vi.fn(),
  reportDenials: vi.fn(),
}));
vi.mock('../src/services/knock-queue.service.js', () => ({ scheduleKnockTimeout: vi.fn() }));
vi.mock('../src/middleware/room-access.js', () => ({
  canLockRoomDecision: vi.fn(() => false),
  canSetDoorDecision: vi.fn(() => false),
  evaluateRoomAccess: vi.fn(async () => ({ allowed: false })),
  hasRoomAclEntry: vi.fn(async () => false),
  loadRoom: vi.fn(async () => null),
}));

import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import * as presence from '../src/services/presence.service.js';

let app: ReturnType<typeof Fastify> | null = null;

beforeEach(() => {
  h.subscribed.length = 0;
  h.limitQueue.length = 0;
  vi.mocked(presence.setFloor).mockClear();
});

afterEach(async () => {
  if (app) await app.close();
  app = null;
});

function waitFor<T>(fn: () => T | undefined, ms = 3000): Promise<T | undefined> {
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      const v = fn();
      if (v !== undefined || Date.now() - start > ms) return resolve(v);
      setTimeout(tick, 20);
    };
    tick();
  });
}

type Frame = { type: string; data: Record<string, unknown> };

async function subscribe(floorId: string, floorRows: unknown[]) {
  const { default: wsRoutes } = await import('../src/routes/ws.routes.js');
  app = Fastify();
  app.decorate('redis', { publish: async () => 0 } as never);
  await app.register(websocket);
  await app.register(wsRoutes);
  await app.ready();

  const frames: Frame[] = [];
  const ws = await app.injectWS('/bureau/ws', {}, {
    onInit: (c) => {
      c.on('message', (raw: Buffer) => frames.push(JSON.parse(raw.toString())));
    },
  });
  await waitFor(() => frames.find((f) => f.type === 'connected'));

  h.limitQueue.push(floorRows);
  ws.send(JSON.stringify({ type: 'subscribe_floor', floorId }));
  await waitFor(() => frames.find((f) => f.type === 'presence_snapshot' || f.type === 'error'));
  ws.terminate();
  return frames;
}

describe('bureau ws subscribe_floor is org-scoped', () => {
  it('refuses a floor id that is not in the caller\'s org', async () => {
    const frames = await subscribe(OTHER_ORG_FLOOR, []);
    expect(frames.find((f) => f.type === 'connected')).toBeDefined();
    expect(frames.some((f) => f.type === 'presence_snapshot')).toBe(false);
    expect(JSON.stringify(frames)).not.toContain('floor-occupant');
    expect(h.subscribed).not.toContain(`bureau:floor:${OTHER_ORG_FLOOR}`);
    expect(presence.setFloor).not.toHaveBeenCalled();
    expect(frames.some((f) => f.type === 'error' && f.data?.code === 'NOT_FOUND')).toBe(true);
  });

  it('refuses a malformed floor id without a lookup', async () => {
    const frames = await subscribe('not-a-floor-id', [{ id: 'not-a-floor-id', org_id: USER_ORG, archived_at: null }]);
    expect(frames.some((f) => f.type === 'presence_snapshot')).toBe(false);
    expect(presence.setFloor).not.toHaveBeenCalled();
  });

  it('subscribes to a floor in the caller\'s own org', async () => {
    const frames = await subscribe(OWN_FLOOR, [{ id: OWN_FLOOR, org_id: USER_ORG, archived_at: null }]);
    const snapshot = frames.find((f) => f.type === 'presence_snapshot');
    expect(snapshot?.data.floorId).toBe(OWN_FLOOR);
    expect(h.subscribed).toContain(`bureau:floor:${OWN_FLOOR}`);
    expect(presence.setFloor).toHaveBeenCalledTimes(1);
    void USER_ID;
  });
});
