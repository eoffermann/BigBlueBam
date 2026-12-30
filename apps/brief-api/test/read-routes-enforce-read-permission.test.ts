import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import {
  buildGatedApp,
  catalogReadRoutes,
  guestReadFailures,
  guestRouteFailures,
  HARNESS_ID,
  type GatedApp,
} from '@bigbluebam/permissions/testing';

// Every Brief read route enforces the read permission id the catalog
// defines for it, so the built-in role defaults decide who reads documents,
// exactly as they decide writes. Visibility (private, project,
// organization) still decides which documents a reader sees; the read id
// decides whether the role reads Brief at all. The built-in Guest group
// holds no Brief id: a guest gets 403 on every read, organization-visible
// documents included. A viewer holds the read ids and passes the gate.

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

import collaboratorRoutes from '../src/routes/collaborator.routes.js';
import commentRoutes from '../src/routes/comment.routes.js';
import documentRoutes from '../src/routes/document.routes.js';
import embedRoutes from '../src/routes/embed.routes.js';
import exportRoutes from '../src/routes/export.routes.js';
import folderRoutes from '../src/routes/folder.routes.js';
import linkRoutes from '../src/routes/link.routes.js';
import templateRoutes from '../src/routes/template.routes.js';
import versionRoutes from '../src/routes/version.routes.js';

const readIdByRoute = catalogReadRoutes('brief');

describe.each(['on', 'warn'] as const)('Brief read routes hold their gate (BBB_PERMISSIONS_ENFORCE=%s)', (mode) => {
  let g: GatedApp;

  beforeAll(async () => {
    g = await buildGatedApp({
      mode,
      register: async (app) => {
        for (const r of [
          collaboratorRoutes,
          commentRoutes,
          documentRoutes,
          embedRoutes,
          exportRoutes,
          folderRoutes,
          linkRoutes,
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
    expect(reads.length).toBeGreaterThanOrEqual(20);
    for (const key of ['GET /documents', 'GET /documents/:id', 'GET /documents/:id/yjs-state']) {
      expect(reads).toContain(key);
    }
  });

  it("a guest is denied every read route in this mode; in 'on' each enforces its catalog read id", async () => {
    expect(await guestReadFailures(g, readIdByRoute)).toEqual([]);
  });

  // A reader reaches these writes (they need only read access to the
  // document), and duplicate returns the copied document with its content,
  // so they enforce their ids too: the Guest group holds none of them.
  it('a guest is refused duplicate, star and the comment writes, by their ids', async () => {
    expect(
      await guestRouteFailures(g, {
        'POST /documents/:id/duplicate': 'brief.document.duplicate',
        'POST /documents/:id/star': 'brief.document_star.create',
        'POST /documents/:id/comments': 'brief.document_comment.create',
        'PATCH /comments/:commentId': 'brief.comment.update',
        'DELETE /comments/:commentId': 'brief.comment.delete',
        'POST /comments/:commentId/resolve': 'brief.comment_resolve.create',
        'POST /comments/:commentId/reactions': 'brief.comment_reaction.create',
        'DELETE /comments/:commentId/reactions/:emoji': 'brief.comment_reaction.delete',
      }),
    ).toEqual([]);
  });

  it('a viewer passes the read gate (the role default allows it)', async () => {
    g.setCaller('viewer');
    g.asked.length = 0;
    const res = await g.app.inject({ method: 'GET', url: `/documents/${HARNESS_ID}` });
    expect(g.asked).toContain('brief.document.get');
    const err = (res.json() as { error?: { code?: string; details?: { required_role?: string }[] } }).error;
    expect(err?.code).not.toBe('PERMISSION_DENIED');
    expect(err?.details?.[0]?.required_role).toBeUndefined();
  });
});
