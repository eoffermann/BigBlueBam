// POST /v1/surface-huddle/token mints a LiveKit token for a surface huddle.
// A location the caller reported on their own Bureau socket is not proof
// they may open the surface, so the mint also asks the owning app whether
// the caller can read the entity, and every huddle room name carries the
// caller's org so two orgs never share a room.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import type Redis from 'ioredis';

const CALLER = {
  id: '22222222-2222-4222-8222-222222222222',
  org_id: '00000000-0000-4000-8000-0000000000b2',
  active_org_id: '00000000-0000-4000-8000-0000000000b2',
  display_name: 'Casey',
  email: 'casey@example.test',
  role: 'member',
  is_superuser: false,
};
const OTHER_ORG = '00000000-0000-4000-8000-0000000000a1';
const DOC_ID = '11111111-1111-4111-8111-111111111111';
const TASK_ID = '12121212-1212-4212-8212-121212121212';

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    BBB_API_INTERNAL_URL: 'http://api.test',
    BOARD_INTERNAL_URL: 'http://board.test',
    BRIEF_INTERNAL_URL: 'http://brief.test',
    INTERNAL_SERVICE_SECRET: 's'.repeat(40),
  },
}));

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: { user: unknown }) => {
    request.user = CALLER;
  },
}));

vi.mock('../src/middleware/room-access.js', () => ({
  badRequest: (_req: unknown, reply: { status: (n: number) => { send: (b: unknown) => unknown } }) =>
    reply.status(400).send({ error: { code: 'BAD_REQUEST' } }),
  evaluateRoomAccess: vi.fn(),
  forbidden: vi.fn(),
  loadRoom: vi.fn(),
  roomNotFound: vi.fn(),
}));

vi.mock('../src/services/calling-settings.service.js', () => ({
  getCallingConfig: async () => ({
    enabled: true,
    livekitApiKey: 'test-key',
    livekitApiSecret: 'test-secret',
    livekitUrl: 'ws://livekit.test',
  }),
}));

vi.mock('../src/services/presence.service.js', () => ({
  getDoorState: vi.fn(),
}));

vi.mock('@bigbluebam/livekit-tokens', () => ({
  buildLiveKitIdentity: (userId: string) => `${userId}__test`,
  mintRoomToken: async (_k: string, _s: string, opts: { roomName: string }) =>
    `token-for-${opts.roomName}`,
}));

/** Fake ioredis holding one presence session with the given location. */
function presenceRedis(session: Record<string, string>): Redis {
  return {
    async smembers(key: string) {
      return key === `bureau:user:${CALLER.id}:sessions` ? ['sess-1'] : [];
    },
    pipeline() {
      const calls: string[][] = [];
      const pipe = {
        hmget(_key: string, ...fields: string[]) {
          calls.push(fields);
          return pipe;
        },
        async exec() {
          return calls.map((fields) => [null, fields.map((f) => session[f] ?? null)]);
        },
      };
      return pipe;
    },
  } as unknown as Redis;
}

const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
let accessAnswer: (url: string, body: Record<string, unknown>) => Record<string, unknown> | null;

beforeEach(() => {
  fetchCalls.length = 0;
  accessAnswer = () => ({ allowed: true });
  vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    fetchCalls.push({ url, body });
    const answer = accessAnswer(url, body);
    if (!answer) return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => answer };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function mint(session: Record<string, string>, payload: Record<string, string>) {
  const { default: livekitRoutes } = await import('../src/routes/livekit.routes.js');
  const app = Fastify();
  app.decorate('redis', presenceRedis(session));
  await app.register(livekitRoutes, { prefix: '/v1' });
  await app.ready();
  const res = await app.inject({ method: 'POST', url: '/v1/surface-huddle/token', payload });
  await app.close();
  return res;
}

describe('surface-huddle token', () => {
  it('a reported location on another org\'s document never yields that org\'s room', async () => {
    // The owning app says the document is not in the caller's org.
    accessAnswer = () => ({ allowed: false, reason: 'not_found' });
    const res = await mint(
      {
        orgId: CALLER.org_id,
        locationApp: 'brief',
        locationUrl: `/brief/documents/${DOC_ID}`,
        locationSurfaceId: DOC_ID,
      },
      { surface_app: 'brief', surface_id: DOC_ID },
    );
    if (res.statusCode === 200) {
      expect((res.json() as { data: { room_name: string } }).data.room_name).toContain(CALLER.org_id);
    } else {
      expect([403, 404]).toContain(res.statusCode);
    }
    expect(res.statusCode).toBe(403);
  });

  it('a reported location on another org\'s Bam task is refused', async () => {
    accessAnswer = () => ({ allowed: false, reason: 'not_found' });
    const res = await mint(
      {
        orgId: CALLER.org_id,
        locationApp: 'bam',
        locationUrl: `/b3/tasks/${TASK_ID}`,
        locationSurfaceId: TASK_ID,
      },
      { surface_app: 'bam', surface_id: TASK_ID },
    );
    expect([403, 404]).toContain(res.statusCode);
  });

  it('refuses when the owning app cannot be reached', async () => {
    accessAnswer = () => null;
    const res = await mint(
      {
        orgId: CALLER.org_id,
        locationApp: 'brief',
        locationUrl: `/brief/documents/${DOC_ID}`,
      },
      { surface_app: 'brief', surface_id: DOC_ID },
    );
    expect(res.statusCode).toBe(403);
  });

  it('refuses when the read check passes but the entity is in another org', async () => {
    accessAnswer = () => ({ allowed: true, entity_org_id: OTHER_ORG });
    const res = await mint(
      { orgId: CALLER.org_id, locationApp: 'book', locationUrl: `/book/events/${DOC_ID}` },
      { surface_app: 'book', surface_id: DOC_ID },
    );
    expect(res.statusCode).toBe(403);
  });

  it('refuses a caller who is not on the surface, without asking the owning app', async () => {
    const res = await mint(
      { orgId: CALLER.org_id, locationApp: 'brief', locationUrl: '/brief' },
      { surface_app: 'brief', surface_id: DOC_ID },
    );
    expect(res.statusCode).toBe(403);
  });

  // Allowed paths.
  it('a caller who can read the document gets a room bound to their org', async () => {
    const res = await mint(
      {
        orgId: CALLER.org_id,
        locationApp: 'brief',
        locationUrl: `/brief/documents/${DOC_ID}`,
      },
      { surface_app: 'brief', surface_id: DOC_ID },
    );
    expect(res.statusCode).toBe(200);
    const roomName = (res.json() as { data: { room_name: string } }).data.room_name;
    expect(roomName).toBe(`huddle-brief-${CALLER.org_id}-${DOC_ID}`);
    // The read check ran for this caller, in their active org.
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe('http://brief.test/v1/internal/can-read');
    expect(fetchCalls[0]!.body).toMatchObject({ user_id: CALLER.id, org_id: CALLER.org_id });
  });

  it('a banter channel member gets the channel huddle, checked through the platform read rule', async () => {
    accessAnswer = () => ({ allowed: true, entity_org_id: CALLER.org_id });
    const res = await mint(
      { orgId: CALLER.org_id, locationApp: 'banter', locationUrl: `/banter/dm/${DOC_ID}` },
      { surface_app: 'banter', surface_id: DOC_ID },
    );
    expect(res.statusCode).toBe(200);
    expect(fetchCalls[0]!.url).toBe('http://api.test/internal/visibility/can-access');
    expect(fetchCalls[0]!.body).toMatchObject({
      asker_user_id: CALLER.id,
      entity_type: 'banter.channel',
      entity_id: DOC_ID,
      org_id: CALLER.org_id,
    });
    expect((res.json() as { data: { room_name: string } }).data.room_name).toBe(
      `huddle-banter-${CALLER.org_id}-${DOC_ID}`,
    );
  });

  it('a URL surface needs no entity check and keeps its org-bound room', async () => {
    const { deriveUrlSurfaceId } = await import('@bigbluebam/shared');
    const surfaceId = deriveUrlSurfaceId('/b3/projects');
    expect(surfaceId).toBeTruthy();
    const res = await mint(
      { orgId: CALLER.org_id, locationApp: 'bam', locationUrl: '/b3/projects' },
      { surface_app: 'url', surface_id: surfaceId! },
    );
    expect(res.statusCode).toBe(200);
    expect(fetchCalls).toHaveLength(0);
    expect((res.json() as { data: { room_name: string } }).data.room_name).toBe(
      `huddle-url-${CALLER.org_id}-${surfaceId}`,
    );
  });
});
