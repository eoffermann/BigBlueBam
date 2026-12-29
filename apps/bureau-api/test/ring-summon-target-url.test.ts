// POST /v1/ring and POST /v1/summon carry a URL that the recipient's
// browser navigates to. Both only accept a page of this suite and pass it on
// as its same-origin path; rings still only reach members of the sender's
// org. The allowed paths (admin force-invite, URL-surface ring, summon to a
// suite page) are pinned here so the input rule cannot turn into a false
// deny.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveUrlSurfaceId } from '@bigbluebam/shared';

const COLLEAGUE_ID = '33333333-3333-4333-8333-333333333333';
const OUTSIDER_ID = '55555555-5555-4555-8555-555555555555';

const h = vi.hoisted(() => {
  const rowsQueue: unknown[][] = [];
  const user = {
    id: '22222222-2222-4222-8222-222222222222',
    org_id: '00000000-0000-4000-8000-0000000000b2',
    display_name: 'Skipper',
    role: 'admin',
    is_superuser: false,
  };
  return { rowsQueue, user };
});

vi.mock('../src/env.js', () => ({
  env: { REDIS_URL: 'redis://localhost:6379', NODE_ENV: 'test' },
}));

vi.mock('../src/db/index.js', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'from', 'innerJoin', 'leftJoin', 'where', 'orderBy']) {
    chain[m] = () => chain;
  }
  chain.limit = async () => [];
  // biome-ignore lint/suspicious/noThenProperty: stands in for drizzle's thenable query builder.
  chain.then = (resolve: (v: unknown[]) => void) => resolve(h.rowsQueue.shift() ?? []);
  return { db: chain, connection: { end: async () => {} } };
});

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: { user?: unknown }) => {
    request.user = { ...h.user };
  },
}));

vi.mock('../src/services/dnd-check.service.js', () => ({ isUserInDnd: vi.fn(async () => false) }));
vi.mock('../src/services/ring.service.js', () => ({
  ringUser: vi.fn(async () => ({ ring_token: 't', expires_at: 'x', delivered: 1 })),
  forceNavigateUser: vi.fn(async () => ({ ring_token: 'f', expires_at: 'x', delivered: 1 })),
}));
vi.mock('../src/services/summon.service.js', () => ({
  planSummon: vi.fn(async () => ({
    summonId: 's1',
    fromRoomId: null,
    eligibleRecipients: [],
    deniedRecipients: [],
    canShare: true,
  })),
  recordSummon: vi.fn(async () => 'summon-1'),
  fanOutSummon: vi.fn(async () => {}),
  grantAccessAndSummon: vi.fn(),
  reportDenials: vi.fn(),
}));
vi.mock('../src/services/notify.service.js', () => ({ enqueueBureauNotification: vi.fn() }));

import Fastify from 'fastify';
import ringRoutes from '../src/routes/ring.routes.js';
import summonsRoutes from '../src/routes/summons.routes.js';
import { forceNavigateUser, ringUser } from '../src/services/ring.service.js';
import { fanOutSummon, planSummon } from '../src/services/summon.service.js';

async function buildApp() {
  const app = Fastify();
  app.decorate('redis', { publish: async () => 0 } as never);
  await app.register(ringRoutes, { prefix: '/v1' });
  await app.register(summonsRoutes, { prefix: '/v1' });
  await app.ready();
  return app;
}

beforeEach(() => {
  h.rowsQueue.length = 0;
  h.user.role = 'admin';
  vi.clearAllMocks();
});

describe('POST /v1/ring surface_url', () => {
  it('lets an org admin force-invite a colleague, passing on the page path', async () => {
    h.rowsQueue.push([{ id: COLLEAGUE_ID }]);
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/ring',
      payload: {
        to_user_id: COLLEAGUE_ID,
        surface_app: 'bam',
        surface_id: 'abc',
        surface_url: 'https://suite.example/b3/projects/p1/board?view=list',
        force: true,
      },
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(vi.mocked(forceNavigateUser)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(forceNavigateUser).mock.calls[0]?.[3]).toBe(COLLEAGUE_ID);
    expect(vi.mocked(forceNavigateUser).mock.calls[0]?.[4]).toBe('/b3/projects/p1/board?view=list');
  });

  it('rings a colleague on a URL surface', async () => {
    h.user.role = 'member';
    h.rowsQueue.push([{ id: COLLEAGUE_ID }]);
    const url = 'https://suite.example/beacon/rescue-sighting-report';
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/ring',
      payload: {
        to_user_id: COLLEAGUE_ID,
        surface_app: 'url',
        surface_id: deriveUrlSurfaceId(url),
        surface_url: url,
      },
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(vi.mocked(ringUser).mock.calls[0]?.[8]).toBe('/beacon/rescue-sighting-report');
  });

  for (const surfaceUrl of [
    'javascript:void(0)',
    '//elsewhere.example/b3',
    'data:text/plain,x',
    '/t/c/abc',
  ]) {
    it(`refuses surface_url ${JSON.stringify(surfaceUrl)}`, async () => {
      h.rowsQueue.push([{ id: COLLEAGUE_ID }]);
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/v1/ring',
        payload: {
          to_user_id: COLLEAGUE_ID,
          surface_app: 'bam',
          surface_id: 'abc',
          surface_url: surfaceUrl,
          force: true,
        },
      });
      await app.close();

      expect(res.statusCode).toBe(400);
      expect(vi.mocked(forceNavigateUser)).not.toHaveBeenCalled();
      expect(vi.mocked(ringUser)).not.toHaveBeenCalled();
    });
  }

  it('does not ring a user outside the sender org', async () => {
    // No membership row comes back for the outsider.
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/ring',
      payload: {
        to_user_id: OUTSIDER_ID,
        surface_app: 'bam',
        surface_id: 'abc',
        surface_url: '/b3/projects/p1',
        force: true,
      },
    });
    await app.close();

    expect(res.statusCode).toBe(404);
    expect(vi.mocked(forceNavigateUser)).not.toHaveBeenCalled();
  });
});

describe('POST /v1/summon target_url', () => {
  it('summons to a suite page, passing on its path', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/summon',
      payload: { target_url: 'https://suite.example/board/b1?x=1', target_app: 'board' },
    });
    await app.close();

    expect(res.statusCode).toBeLessThan(400);
    expect(vi.mocked(planSummon).mock.calls[0]?.[1]).toMatchObject({ targetUrl: '/board/b1?x=1' });
    expect(vi.mocked(fanOutSummon).mock.calls[0]?.[0]).toMatchObject({
      targetUrl: '/board/b1?x=1',
    });
  });

  it('refuses a target that is not a suite page', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/summon',
      payload: { target_url: 'javascript:void(0)', target_app: 'board' },
    });
    await app.close();

    expect(res.statusCode).toBe(400);
    expect(vi.mocked(planSummon)).not.toHaveBeenCalled();
  });
});
