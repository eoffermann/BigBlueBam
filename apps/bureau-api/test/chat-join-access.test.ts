// /bureau/ws `chat_join` checks the client-chosen chat key the same way the
// huddle mint does: a page's chat needs presence on it plus read access to
// the entity, and a spatial room's chat needs room access. A refused join
// gets an error frame: no transcript, no subscription, no participation.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const USER_ORG = '00000000-0000-4000-8000-0000000000b2';
const DOC = '11111111-1111-4111-8111-111111111111';
const ROOM = '55555555-5555-4555-8555-555555555555';

const h = vi.hoisted(() => {
  const subscribed: string[] = [];
  const limitQueue: unknown[][] = [];
  return {
    subscribed,
    limitQueue,
    onSurface: true,
    canRead: false,
    room: null as Record<string, unknown> | null,
    roomAllowed: false,
  };
});

vi.mock('../src/services/surface-presence.service.js', () => ({
  isUserOnSurfaceWithGrace: vi.fn(async () => h.onSurface),
}));
vi.mock('../src/services/cross-app-access.service.js', () => ({
  canReadSurfaceEntity: vi.fn(async () => h.canRead),
}));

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
  getDoorState: vi.fn(async () => null),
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
  evaluateRoomAccess: vi.fn(async () => ({ allowed: h.roomAllowed })),
  hasRoomAclEntry: vi.fn(async () => false),
  loadRoom: vi.fn(async () => h.room),
}));

import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import * as chat from '../src/services/chat.service.js';

let app: ReturnType<typeof Fastify> | null = null;

beforeEach(() => {
  h.subscribed.length = 0;
  h.limitQueue.length = 0;
  h.onSurface = true;
  h.canRead = false;
  h.room = null;
  h.roomAllowed = false;
  vi.mocked(chat.listRecentMessages).mockClear();
  vi.mocked(chat.recordParticipant).mockClear();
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

async function joinChat(roomKey: string, app_: string) {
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

  ws.send(JSON.stringify({ type: 'chat_join', roomKey, app: app_, label: 'x' }));
  await waitFor(() => frames.find((f) => f.type === 'chat_joined' || f.type === 'error'));
  ws.terminate();
  return frames;
}

const chatChan = (key: string) => `bureau:chat:${USER_ORG}:${key}`;

describe('bureau ws chat_join checks access to the chat key', () => {
  it("refuses a document's chat when the caller cannot read the document", async () => {
    h.canRead = false;
    const frames = await joinChat(DOC, 'brief');
    expect(frames.some((f) => f.type === 'chat_joined')).toBe(false);
    expect(frames.some((f) => f.type === 'error' && f.data?.code === 'CHAT_FORBIDDEN')).toBe(true);
    expect(h.subscribed).not.toContain(chatChan(DOC));
    expect(chat.listRecentMessages).not.toHaveBeenCalled();
    expect(chat.recordParticipant).not.toHaveBeenCalled();
  });

  it("refuses a locked room's chat when the caller may not enter", async () => {
    h.room = { id: ROOM, org_id: USER_ORG };
    h.roomAllowed = false;
    const frames = await joinChat(ROOM, 'bureau');
    expect(frames.some((f) => f.type === 'chat_joined')).toBe(false);
    expect(chat.listRecentMessages).not.toHaveBeenCalled();
  });

  // Allowed paths.
  it("joins a readable document's chat", async () => {
    h.canRead = true;
    const frames = await joinChat(DOC, 'brief');
    expect(frames.some((f) => f.type === 'chat_joined')).toBe(true);
    expect(h.subscribed).toContain(chatChan(DOC));
    expect(chat.recordParticipant).toHaveBeenCalledTimes(1);
  });

  it("joins a room's chat when the caller may enter", async () => {
    h.room = { id: ROOM, org_id: USER_ORG };
    h.roomAllowed = true;
    const frames = await joinChat(ROOM, 'bureau');
    expect(frames.some((f) => f.type === 'chat_joined')).toBe(true);
  });
});
