import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import {
  buildGatedApp,
  catalogReadRoutes,
  guestReadFailures,
  guestRouteFailures,
  HARNESS_ID,
  type GatedApp,
} from '@bigbluebam/permissions/testing';

// Every Board read route enforces the read permission id the catalog
// defines for it, so the built-in role defaults decide who reads boards,
// exactly as they decide writes. Visibility (private, project,
// organization) still decides which boards a reader sees; the read id
// decides whether the role reads Board at all. The built-in Guest group
// holds no Board id: a guest gets 403 on every read, organization-visible
// boards included. A viewer holds the read ids and passes the gate.

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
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

import boardRoutes from '../src/routes/board.routes.js';
import chatRoutes from '../src/routes/chat.routes.js';
import collaboratorRoutes from '../src/routes/collaborator.routes.js';
import elementRoutes from '../src/routes/element.routes.js';
import linkRoutes from '../src/routes/link.routes.js';
import sceneRoutes from '../src/routes/scene.routes.js';
import templateRoutes from '../src/routes/template.routes.js';
import versionRoutes from '../src/routes/version.routes.js';

const readIdByRoute = catalogReadRoutes('board');

describe.each(['on', 'warn'] as const)('Board read routes hold their gate (BBB_PERMISSIONS_ENFORCE=%s)', (mode) => {
  let g: GatedApp;

  beforeAll(async () => {
    g = await buildGatedApp({
      mode,
      decorate: (app) => app.decorate('redis', null),
      register: async (app) => {
        for (const r of [
          boardRoutes,
          chatRoutes,
          collaboratorRoutes,
          elementRoutes,
          linkRoutes,
          sceneRoutes,
          templateRoutes,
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
    expect(reads.length).toBeGreaterThanOrEqual(19);
    for (const key of ['GET /boards', 'GET /boards/:id', 'GET /boards/:id/scene', 'POST /boards/:id/export']) {
      expect(reads).toContain(key);
    }
  });

  it("a guest is denied every read route in this mode; in 'on' each enforces its catalog read id", async () => {
    expect(await guestReadFailures(g, readIdByRoute)).toEqual([]);
  });

  // A reader reaches these writes (they need only read access to the
  // board), and duplicate returns the copied board with its content, so
  // they enforce their ids too: the Guest group holds none of them.
  it('a guest is refused duplicate, star and template use, by their ids', async () => {
    expect(
      await guestRouteFailures(g, {
        'POST /boards/:id/duplicate': 'board.board.duplicate',
        'POST /boards/:id/star': 'board.board_star.create',
        'POST /templates/:id/instantiate': 'board.template_instantiate.create',
      }),
    ).toEqual([]);
  });

  it('a viewer passes the read gate (the role default allows it)', async () => {
    g.setCaller('viewer');
    g.asked.length = 0;
    const res = await g.app.inject({ method: 'GET', url: `/boards/${HARNESS_ID}` });
    expect(g.asked).toContain('board.board.get');
    const err = (res.json() as { error?: { code?: string; details?: { required_role?: string }[] } }).error;
    expect(err?.code).not.toBe('PERMISSION_DENIED');
    expect(err?.details?.[0]?.required_role).toBeUndefined();
  });
});
