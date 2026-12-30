import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import {
  buildGatedApp,
  catalogReadRoutes,
  guestReadFailures,
  guestRouteFailures,
  HARNESS_ID,
  type GatedApp,
} from '@bigbluebam/permissions/testing';

// Every Beacon read route enforces the read permission id the catalog
// defines for it, so the built-in role defaults decide who reads articles,
// exactly as they decide writes. Visibility (Public, Organization, Project,
// Private) still decides which articles a reader sees; the read id decides
// whether the role reads Beacon at all. The built-in Guest group holds no
// Beacon id: a guest gets 403 on every read, the Organization-visible list
// included. A viewer holds the read ids and passes the gate.

// Search runs as POST; the catalog files it under its own read-shaped id.
const EXTRA: Record<string, string> = {
  'POST /search': 'beacon.search.create',
  'POST /search/context': 'beacon.search_context.create',
};

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    QDRANT_URL: 'http://qdrant:6333',
    S3_ENDPOINT: 'http://minio:9000',
    S3_ACCESS_KEY: 'test',
    S3_SECRET_KEY: 'test',
    S3_BUCKET: 'beacon',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    BBB_PERMISSIONS_ENFORCE: 'on',
  },
}));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));

import attachmentsRoutes from '../src/routes/attachments.routes.js';
import beaconRoutes from '../src/routes/beacon.routes.js';
import commentsRoutes from '../src/routes/comments.routes.js';
import graphRoutes from '../src/routes/graph.routes.js';
import linkRoutes from '../src/routes/link.routes.js';
import policyRoutes from '../src/routes/policy.routes.js';
import searchRoutes from '../src/routes/search.routes.js';
import tagRoutes from '../src/routes/tag.routes.js';
import versionRoutes from '../src/routes/version.routes.js';

const readIdByRoute = catalogReadRoutes('beacon', EXTRA);

describe.each(['on', 'warn'] as const)('Beacon read routes hold their gate (BBB_PERMISSIONS_ENFORCE=%s)', (mode) => {
  let g: GatedApp;

  beforeAll(async () => {
    g = await buildGatedApp({
      mode,
      register: async (app) => {
        for (const r of [
          attachmentsRoutes,
          beaconRoutes,
          commentsRoutes,
          graphRoutes,
          linkRoutes,
          policyRoutes,
          searchRoutes,
          tagRoutes,
          versionRoutes,
        ]) {
          await app.register(r);
        }
      },
    });
  });
  afterAll(async () => {
    await g.close();
  });

  it('covers every catalog read route the app registers', () => {
    const reads = g.routes.filter((r) => readIdByRoute.has(r.key)).map((r) => r.key);
    expect(reads.length).toBeGreaterThanOrEqual(20);
    for (const key of ['GET /beacons', 'GET /beacons/:id', 'GET /beacons/by-slug/:slug', 'POST /search']) {
      expect(reads).toContain(key);
    }
  });

  it("a guest is denied every read route in this mode; in 'on' each enforces its catalog read id", async () => {
    expect(await guestReadFailures(g, readIdByRoute)).toEqual([]);
  });

  // Commenting needs only read access to the article, so the comment
  // writes enforce their ids too: the Guest group holds none of them.
  it('a guest is refused the comment writes, by their ids', async () => {
    expect(
      await guestRouteFailures(g, {
        'POST /beacons/:id/comments': 'beacon.beacon_comment.create',
        'PUT /beacons/:id/comments/:commentId': 'beacon.beacon_comment.update',
        'DELETE /beacons/:id/comments/:commentId': 'beacon.beacon_comment.delete',
      }),
    ).toEqual([]);
  });

  it('a viewer passes the read gate (the role default allows it)', async () => {
    g.setCaller('viewer');
    g.asked.length = 0;
    const res = await g.app.inject({ method: 'GET', url: `/beacons/${HARNESS_ID}` });
    expect(g.asked).toContain('beacon.beacon.get');
    const err = (res.json() as { error?: { code?: string; details?: { required_role?: string }[] } }).error;
    expect(err?.code).not.toBe('PERMISSION_DENIED');
    expect(err?.details?.[0]?.required_role).toBeUndefined();
  });
});
