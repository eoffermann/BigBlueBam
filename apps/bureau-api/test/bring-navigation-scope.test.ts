// /bureau/ws Bring and summon frames carry a URL that one user supplies and
// other users' browsers navigate to. These tests pin the rules for those
// frames:
//
//   - a Bring only reaches people who are members of the leader's org
//     (the same rule ring.routes.ts applies to rings);
//   - the relayed URL is always a same-origin suite path (see
//     toSuiteNavPath in @bigbluebam/shared); anything else is refused;
//   - the normal flows (an org admin forcing a Bring on a colleague, a
//     member asking a colleague to follow, the leader moving on, a
//     summon to a suite page) still work.
//
// The db mock answers `.limit()` lookups from `limitQueue` (the session)
// and every other awaited query from `rowsQueue` (the leader's org
// memberships, then the follower membership lookup), defaulting to no rows.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const LEADER_ID = '22222222-2222-4222-8222-222222222222';
const LEADER_ORG = '00000000-0000-4000-8000-0000000000b2';
const COLLEAGUE_ID = '33333333-3333-4333-8333-333333333333';
const OUTSIDER_ID = '55555555-5555-4555-8555-555555555555';

const h = vi.hoisted(() => {
  const limitQueue: unknown[][] = [];
  const rowsQueue: unknown[][] = [];
  return { limitQueue, rowsQueue };
});

vi.mock('../src/env.js', () => ({
  env: { REDIS_URL: 'redis://localhost:6379', NODE_ENV: 'test' },
}));

vi.mock('../src/db/index.js', () => {
  const chain: Record<string, unknown> = {};
  for (const m of [
    'select',
    'from',
    'innerJoin',
    'leftJoin',
    'where',
    'orderBy',
    'insert',
    'values',
    'update',
    'set',
    'delete',
    'onConflictDoNothing',
    'onConflictDoUpdate',
    'returning',
  ]) {
    chain[m] = () => chain;
  }
  chain.limit = async () => h.limitQueue.shift() ?? [];
  // biome-ignore lint/suspicious/noThenProperty: stands in for drizzle's thenable query builder.
  chain.then = (resolve: (v: unknown[]) => void) => resolve(h.rowsQueue.shift() ?? []);
  return { db: chain, connection: { end: async () => {} } };
});

vi.mock('ioredis', () => {
  class FakeRedis {
    on() {
      return this;
    }
    async connect() {}
    async subscribe() {}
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
  snapshotFloor: vi.fn(async () => ({ occupancy: {}, roomState: {} })),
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
  startFollow: vi.fn(async () => 1),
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
  fanOutSummon: vi.fn(async () => {}),
  grantAccessAndSummon: vi.fn(),
  planSummon: vi.fn(async () => null),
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
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import { publishUserTarget } from '../src/services/presence-publisher.service.js';
import { updateLocation } from '../src/services/presence.service.js';
import { getFollowers, setBringTarget, startFollow } from '../src/lib/bring-state.js';
import { planSummon } from '../src/services/summon.service.js';

type Frame = { type: string; data: Record<string, unknown> };

let app: ReturnType<typeof Fastify> | null = null;

beforeEach(() => {
  h.limitQueue.length = 0;
  h.rowsQueue.length = 0;
  vi.clearAllMocks();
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

async function connectAs(role: 'owner' | 'admin' | 'member') {
  // Socket auth (lib/socket-identity.ts): the cookie session lookup ends in
  // .limit(), then the leader's org memberships (with their role) are an
  // awaited query, answered ahead of anything a test queued for later.
  h.limitQueue.push([
    {
      session: { id: 'sess', expires_at: new Date(Date.now() + 3_600_000), active_org_id: null },
      user: {
        id: LEADER_ID,
        org_id: LEADER_ORG,
        display_name: 'Skipper',
        is_active: true,
        is_superuser: false,
      },
    },
  ]);
  h.rowsQueue.unshift([{ org_id: LEADER_ORG, role, is_default: true, joined_at: new Date(2026, 0, 1) }]);

  const { default: wsRoutes } = await import('../src/routes/ws.routes.js');
  app = Fastify();
  app.decorate('redis', { publish: async () => 0 } as never);
  await app.register(cookie);
  await app.register(websocket);
  await app.register(wsRoutes);
  await app.ready();

  const frames: Frame[] = [];
  const ws = await app.injectWS(
    '/bureau/ws',
    { headers: { cookie: 'session=sess' } },
    {
      onInit: (c) => {
        c.on('message', (raw: Buffer) => frames.push(JSON.parse(raw.toString())));
      },
    },
  );
  await waitFor(() => frames.find((f) => f.type === 'connected'));
  expect(frames.find((f) => f.type === 'connected')).toBeDefined();
  return { ws, frames };
}

function publishedTo(userId: string): Frame[] {
  return vi
    .mocked(publishUserTarget)
    .mock.calls.filter((c) => c[1] === userId)
    .map((c) => JSON.parse(String(c[2])) as Frame);
}

async function sendAndAwait(
  ws: { send: (s: string) => void },
  frames: Frame[],
  payload: Record<string, unknown>,
  until: (f: Frame) => boolean,
) {
  ws.send(JSON.stringify(payload));
  return waitFor(() => frames.find(until));
}

describe('bureau ws bring_start reaches only members of the leader org', () => {
  it('does not send a forced bring to a user outside the org', async () => {
    // No membership row for the outsider.
    const { ws, frames } = await connectAs('owner');
    const started = await sendAndAwait(
      ws,
      frames,
      {
        type: 'bring_start',
        followerIds: [OUTSIDER_ID],
        url: '/b3/projects/p1/board',
        app: 'bam',
        force: true,
      },
      (f) => f.type === 'bring_started' || f.type === 'error',
    );
    ws.terminate();

    expect(publishedTo(OUTSIDER_ID)).toEqual([]);
    expect(vi.mocked(startFollow)).not.toHaveBeenCalled();
    expect(started?.type).toBe('bring_started');
    expect(started?.data.granted).toEqual([]);
    expect(started?.data.requested).toEqual([]);
  });

  it('does not send a bring request to a user outside the org', async () => {
    const { ws, frames } = await connectAs('member');
    await sendAndAwait(
      ws,
      frames,
      {
        type: 'bring_start',
        followerIds: [OUTSIDER_ID],
        url: '/b3/projects/p1/board',
        app: 'bam',
      },
      (f) => f.type === 'bring_started' || f.type === 'error',
    );
    ws.terminate();

    expect(publishedTo(OUTSIDER_ID)).toEqual([]);
  });

  it('lets an org owner force a bring on a colleague, relaying the page path', async () => {
    h.rowsQueue.push([{ id: COLLEAGUE_ID }]);
    const { ws, frames } = await connectAs('owner');
    const started = await sendAndAwait(
      ws,
      frames,
      {
        type: 'bring_start',
        followerIds: [COLLEAGUE_ID, OUTSIDER_ID],
        url: 'https://suite.example/b3/projects/p1/board?view=kanban',
        app: 'bam',
        label: 'Coconut tracker',
        force: true,
      },
      (f) => f.type === 'bring_started' || f.type === 'error',
    );
    ws.terminate();

    expect(started?.data.granted).toEqual([COLLEAGUE_ID]);
    const toColleague = publishedTo(COLLEAGUE_ID);
    expect(toColleague).toHaveLength(1);
    expect(toColleague[0]?.type).toBe('bring_begin');
    expect(toColleague[0]?.data.url).toBe('/b3/projects/p1/board?view=kanban');
    expect(toColleague[0]?.data.forced).toBe(true);
    expect(publishedTo(OUTSIDER_ID)).toEqual([]);
    expect(vi.mocked(setBringTarget).mock.calls[0]?.[3]).toMatchObject({
      url: '/b3/projects/p1/board?view=kanban',
    });
  });

  it('lets a member ask a colleague to follow (request, not forced)', async () => {
    h.rowsQueue.push([{ id: COLLEAGUE_ID }]);
    const { ws, frames } = await connectAs('member');
    const started = await sendAndAwait(
      ws,
      frames,
      {
        type: 'bring_start',
        followerIds: [COLLEAGUE_ID],
        url: '/brief/documents/d1',
        app: 'brief',
        force: true,
      },
      (f) => f.type === 'bring_started' || f.type === 'error',
    );
    ws.terminate();

    expect(started?.data.requested).toEqual([COLLEAGUE_ID]);
    const toColleague = publishedTo(COLLEAGUE_ID);
    expect(toColleague.map((f) => f.type)).toEqual(['bring_request']);
    expect(toColleague[0]?.data.url).toBe('/brief/documents/d1');
  });
});

describe('bureau ws relays only same-origin suite paths', () => {
  for (const url of ['javascript:void(0)', 'data:text/plain,x', '//elsewhere.example/b3/']) {
    it(`refuses a bring to ${url.slice(0, 14)}...`, async () => {
      h.rowsQueue.push([{ id: COLLEAGUE_ID }]);
      const { ws, frames } = await connectAs('owner');
      const reply = await sendAndAwait(
        ws,
        frames,
        { type: 'bring_start', followerIds: [COLLEAGUE_ID], url, app: 'bam', force: true },
        (f) => f.type === 'bring_started' || f.type === 'error',
      );
      ws.terminate();

      expect(publishedTo(COLLEAGUE_ID)).toEqual([]);
      expect(vi.mocked(setBringTarget)).not.toHaveBeenCalled();
      expect(reply?.type).toBe('bring_started');
      expect(reply?.data.following).toBe(0);
    });
  }

  it('does not fan an unsafe location out to followers as bring_navigate', async () => {
    vi.mocked(getFollowers).mockResolvedValue([COLLEAGUE_ID]);
    h.rowsQueue.push([{ id: COLLEAGUE_ID }]);
    const { ws, frames } = await connectAs('member');
    ws.send(
      JSON.stringify({ type: 'location_update', url: 'javascript:void(0)', app: 'bam' }),
    );
    // A follow-up valid update proves the socket processed the first one.
    ws.send(
      JSON.stringify({
        type: 'location_update',
        url: 'https://suite.example/banter/channels/general',
        app: 'banter',
      }),
    );
    await waitFor(() => (publishedTo(COLLEAGUE_ID).length > 0 ? true : undefined));
    ws.terminate();
    vi.mocked(getFollowers).mockResolvedValue([]);

    const navs = publishedTo(COLLEAGUE_ID).filter((f) => f.type === 'bring_navigate');
    expect(navs.map((f) => f.data.url)).toEqual(['/banter/channels/general']);
    expect(frames.some((f) => f.type === 'error')).toBe(false);
  });

  it('rejects a summon whose target is not a suite page', async () => {
    const { ws, frames } = await connectAs('member');
    const reply = await sendAndAwait(
      ws,
      frames,
      { type: 'summon', targetUrl: 'javascript:void(0)', app: 'bam' },
      (f) => f.type === 'error',
    );
    ws.terminate();

    expect(reply?.data.code).toBe('BAD_FRAME');
    expect(vi.mocked(planSummon)).not.toHaveBeenCalled();
  });

  it('plans a summon to a suite page with its path', async () => {
    const { ws, frames } = await connectAs('member');
    await sendAndAwait(
      ws,
      frames,
      { type: 'summon', targetUrl: 'https://suite.example/board/b1?x=1', app: 'board' },
      (f) => f.type === 'error',
    );
    ws.terminate();

    expect(vi.mocked(planSummon)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(planSummon).mock.calls[0]?.[1]).toMatchObject({
      targetUrl: '/board/b1?x=1',
    });
  });
});

describe('bureau ws location_update keeps presence current', () => {
  async function sendLocations(ws: { send: (s: string) => void }, urls: string[]) {
    for (const url of urls) ws.send(JSON.stringify({ type: 'location_update', url, app: 'bench' }));
    // A trailing marker update proves every earlier frame was processed.
    ws.send(
      JSON.stringify({ type: 'location_update', url: '/bench/marker', app: 'bench' }),
    );
    await waitFor(() =>
      vi.mocked(updateLocation).mock.calls.some((c) => c[2] === '/bench/marker')
        ? true
        : undefined,
    );
  }

  it('stores a page whose query holds a backslash and relays its path', async () => {
    vi.mocked(getFollowers).mockResolvedValue([COLLEAGUE_ID]);
    h.rowsQueue.push([{ id: COLLEAGUE_ID }], [{ id: COLLEAGUE_ID }]);
    const href = new URL('https://suite.example/beacon/search?q=C:\\temp').href;
    const { ws } = await connectAs('member');
    await sendLocations(ws, [href]);
    ws.terminate();
    vi.mocked(getFollowers).mockResolvedValue([]);

    expect(vi.mocked(updateLocation).mock.calls.map((c) => c[2])).toContain(href);
    const navs = publishedTo(COLLEAGUE_ID).filter((f) => f.type === 'bring_navigate');
    expect(navs[0]?.data.url).toBe('/beacon/search?q=C:\\temp');
  });

  it('stores a page that cannot be relayed without sending it to followers', async () => {
    vi.mocked(getFollowers).mockResolvedValue([COLLEAGUE_ID]);
    h.rowsQueue.push([{ id: COLLEAGUE_ID }]);
    const longHref = `https://suite.example/bench/explore?filter=${'x'.repeat(9000)}`;
    const { ws } = await connectAs('member');
    await sendLocations(ws, [longHref]);
    ws.terminate();
    vi.mocked(getFollowers).mockResolvedValue([]);

    expect(vi.mocked(updateLocation).mock.calls.map((c) => c[2])).toContain(longHref);
    const navs = publishedTo(COLLEAGUE_ID).filter((f) => f.type === 'bring_navigate');
    expect(navs.map((f) => f.data.url)).toEqual(['/bench/marker']);
  });

  it('sends the leader location only to followers in the leader org', async () => {
    vi.mocked(getFollowers).mockResolvedValue([COLLEAGUE_ID, OUTSIDER_ID]);
    h.rowsQueue.push([{ id: COLLEAGUE_ID }]);
    const { ws } = await connectAs('member');
    ws.send(
      JSON.stringify({ type: 'location_update', url: '/bench/marker', app: 'bench' }),
    );
    await waitFor(() => (publishedTo(COLLEAGUE_ID).length > 0 ? true : undefined));
    ws.terminate();
    vi.mocked(getFollowers).mockResolvedValue([]);

    expect(publishedTo(COLLEAGUE_ID).map((f) => f.data.url)).toEqual(['/bench/marker']);
    expect(publishedTo(OUTSIDER_ID)).toEqual([]);
  });
});
