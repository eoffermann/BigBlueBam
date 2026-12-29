import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';

// The Banter socket must use the same org as the REST API for a multi-org
// user: X-Org-Id, then sessions.active_org_id (Bam's switch-org), then the
// default membership. It used to pin users.org_id (the home org), so a user
// who had switched orgs could not subscribe to that org's channels.

vi.mock('../src/env.js', () => ({
  env: { REDIS_URL: 'redis://localhost:6379' },
}));

vi.mock('ioredis', () => ({
  default: class {
    async connect() {}
    async subscribe() {}
    on() {}
    async quit() {}
  },
}));

// Each db.select(...) call takes the next queued result. The chain is a real
// Promise with the query-builder methods attached, so it works whether the
// query ends in .limit() or is awaited directly (the membership query).
const queue: unknown[][] = [];
const whereArgs: unknown[] = [];
function chain() {
  const p = Promise.resolve(queue.shift() ?? []);
  const c = Object.assign(p, {
    from: () => c,
    innerJoin: () => c,
    leftJoin: () => c,
    orderBy: () => c,
    where: (arg: unknown) => {
      whereArgs.push(arg);
      return c;
    },
    limit: () => p,
  });
  return c;
}
vi.mock('../src/db/index.js', () => ({
  db: { select: () => chain() },
  connection: { end: vi.fn() },
}));

const HOME_ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const STRANGER_ORG = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const CHANNEL_ID = '55555555-5555-4555-8555-555555555555';

function sessionRow(activeOrgId: string | null) {
  return [
    {
      session: {
        id: 'sess',
        expires_at: new Date(Date.now() + 3_600_000),
        active_org_id: activeOrgId,
      },
      user: {
        id: USER_ID,
        org_id: HOME_ORG,
        email: 'u@example.com',
        display_name: 'U',
        is_active: true,
        is_superuser: false,
      },
    },
  ];
}

function memberships(defaultOrg: string) {
  return [HOME_ORG, OTHER_ORG].map((org_id, i) => ({
    org_id,
    role: 'member',
    is_default: org_id === defaultOrg,
    joined_at: new Date(2026, 0, i + 1),
  }));
}

// True if `value` appears anywhere inside a drizzle SQL object (cycle-safe).
function containsValue(node: unknown, value: string, seen = new Set<unknown>()): boolean {
  if (node === value) return true;
  if (node === null || typeof node !== 'object' || seen.has(node)) return false;
  seen.add(node);
  return Object.values(node as Record<string, unknown>).some((v) => containsValue(v, value, seen));
}

let app: FastifyInstance;

beforeEach(async () => {
  queue.length = 0;
  whereArgs.length = 0;
  const { default: websocketHandler } = await import('../src/ws/handler.js');
  app = Fastify();
  app.decorate('redis', { setex: vi.fn(), del: vi.fn() } as never);
  await app.register(cookie);
  await app.register(websocket);
  await app.register(websocketHandler);
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

type Frame = { type: string; data: Record<string, unknown> };

async function connect(headers: Record<string, string> = {}) {
  const frames: Frame[] = [];
  let closeCode: number | undefined;
  const ws = await app.injectWS(
    '/ws',
    { headers: { cookie: 'session=sess', ...headers } },
    {
      onInit(socket) {
        socket.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
        socket.on('close', (code) => {
          closeCode = code;
        });
      },
    },
  );
  const next = async (type: string) => {
    for (let i = 0; i < 100; i++) {
      const f = frames.find((x) => x.type === type);
      if (f) return f;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`no ${type} frame; got ${JSON.stringify(frames)}`);
  };
  const closed = async () => {
    for (let i = 0; i < 100 && closeCode === undefined; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    return closeCode;
  };
  return { ws, next, closed };
}

describe('Banter WebSocket org context', () => {
  it("uses the session's active org (switch-org), not the home org", async () => {
    queue.push(sessionRow(OTHER_ORG), memberships(HOME_ORG));
    const { ws, next } = await connect();
    const connected = await next('connected');
    expect(connected.data.org_id).toBe(OTHER_ORG);
    ws.terminate();
  });

  it('falls back to the default membership when the session has no active org', async () => {
    queue.push(sessionRow(null), memberships(OTHER_ORG));
    const { ws, next } = await connect();
    expect((await next('connected')).data.org_id).toBe(OTHER_ORG);
    ws.terminate();
  });

  it('honours an X-Org-Id header for an org the user belongs to', async () => {
    queue.push(sessionRow(null), memberships(HOME_ORG));
    const { ws, next } = await connect({ 'x-org-id': OTHER_ORG });
    expect((await next('connected')).data.org_id).toBe(OTHER_ORG);
    ws.terminate();
  });

  it('closes with 4003 for an X-Org-Id the user does not belong to', async () => {
    queue.push(sessionRow(null), memberships(HOME_ORG));
    const { closed } = await connect({ 'x-org-id': STRANGER_ORG });
    expect(await closed()).toBe(4003);
  });

  it('subscribes to a channel in the active org', async () => {
    queue.push(sessionRow(OTHER_ORG), memberships(HOME_ORG));
    const { ws, next } = await connect();
    await next('connected');
    // channel lookup (scoped to the socket org), then channel membership
    const before = whereArgs.length;
    queue.push([{ id: CHANNEL_ID }], [{ id: 'm1' }]);
    ws.send(JSON.stringify({ type: 'subscribe', room: `banter:channel:${CHANNEL_ID}` }));
    const sub = await next('subscribed');
    expect(sub.data.room).toBe(`banter:channel:${CHANNEL_ID}`);
    const channelWhere = whereArgs[before];
    expect(containsValue(channelWhere, OTHER_ORG)).toBe(true);
    expect(containsValue(channelWhere, HOME_ORG)).toBe(false);
    ws.terminate();
  });

  it('still rejects a missing session cookie', async () => {
    let closeCode: number | undefined;
    await app.injectWS('/ws', { headers: {} }, {
      onInit(socket) {
        socket.on('close', (code) => {
          closeCode = code;
        });
      },
    });
    for (let i = 0; i < 100 && closeCode === undefined; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(closeCode).toBe(4001);
  });
});
