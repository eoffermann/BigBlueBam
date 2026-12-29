import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';

// The Bam socket must use the same org as REST for a multi-org user:
// X-Org-Id, then sessions.active_org_id (switch-org), then the default
// membership. It used to drop the session's active org, so a user who had
// switched orgs could not subscribe to that org's project rooms, and an
// X-Org-Id for an org the user is not in was reported as 4001 Unauthorized.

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

const HOME_ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const STRANGER_ORG = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const PROJECT_ID = '55555555-5555-4555-8555-555555555555';

vi.mock('../src/services/role-resolver.js', () => ({
  resolveUserOrgRoles: async () =>
    new Map([
      ['11111111-1111-4111-8111-111111111111', 'member'],
      ['22222222-2222-4222-8222-222222222222', 'member'],
    ]),
}));

// Each db.select(...) call takes the next queued result. The chain is a real
// Promise with the query-builder methods attached, so it works whether the
// query ends in .limit() or is awaited directly (the membership query).
const queue: unknown[][] = [];
function chain() {
  const p = Promise.resolve(queue.shift() ?? []);
  const c = Object.assign(p, {
    from: () => c,
    innerJoin: () => c,
    leftJoin: () => c,
    where: () => c,
    orderBy: () => c,
    limit: () => p,
  });
  return c;
}
vi.mock('../src/db/index.js', () => ({
  db: { select: () => chain() },
  connection: { end: vi.fn() },
}));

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
        avatar_url: null,
        timezone: 'UTC',
        is_active: true,
        is_superuser: false,
        kind: 'human',
      },
    },
  ];
}

function memberships(defaultOrg: string) {
  return [HOME_ORG, OTHER_ORG].map((org_id, i) => ({
    org_id,
    is_default: org_id === defaultOrg,
    joined_at: new Date(2026, 0, i + 1),
  }));
}

let app: FastifyInstance;

beforeEach(async () => {
  queue.length = 0;
  const { default: websocketPlugin } = await import('../src/plugins/websocket.js');
  app = Fastify();
  await app.register(cookie);
  await app.register(websocket);
  await app.register(fp(async () => {}, { name: 'redis' }));
  await app.register(websocketPlugin);
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

type Frame = Record<string, unknown> & { type: string };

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

describe('Bam WebSocket org context', () => {
  it("subscribes to a project in the session's active org (switch-org)", async () => {
    queue.push(sessionRow(OTHER_ORG), memberships(HOME_ORG));
    const { ws, next } = await connect();
    expect((await next('connected')).orgId).toBe(OTHER_ORG);
    // project lookup, then project membership
    queue.push([{ org_id: OTHER_ORG }], [{ id: 'pm1' }]);
    ws.send(JSON.stringify({ type: 'subscribe', room: `project:${PROJECT_ID}` }));
    expect((await next('subscribed')).room).toBe(`project:${PROJECT_ID}`);
    ws.terminate();
  });

  it('refuses a project in another org than the active one', async () => {
    queue.push(sessionRow(OTHER_ORG), memberships(HOME_ORG));
    const { ws, next } = await connect();
    await next('connected');
    queue.push([{ org_id: HOME_ORG }], [{ id: 'pm1' }]);
    ws.send(JSON.stringify({ type: 'subscribe', room: `project:${PROJECT_ID}` }));
    expect((await next('error')).message).toBe('Forbidden');
    ws.terminate();
  });

  it('falls back to the default membership when the session has no active org', async () => {
    queue.push(sessionRow(null), memberships(OTHER_ORG));
    const { ws, next } = await connect();
    expect((await next('connected')).orgId).toBe(OTHER_ORG);
    ws.terminate();
  });

  it('honours an X-Org-Id header for an org the user belongs to', async () => {
    queue.push(sessionRow(null), memberships(HOME_ORG));
    const { ws, next } = await connect({ 'x-org-id': OTHER_ORG });
    expect((await next('connected')).orgId).toBe(OTHER_ORG);
    ws.terminate();
  });

  it('closes with 4003 for an X-Org-Id the user does not belong to', async () => {
    queue.push(sessionRow(null), memberships(HOME_ORG));
    const { closed } = await connect({ 'x-org-id': STRANGER_ORG });
    expect(await closed()).toBe(4003);
  });

  it('still closes with 4001 without a session cookie', async () => {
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
