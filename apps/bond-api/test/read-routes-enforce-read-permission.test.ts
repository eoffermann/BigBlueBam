import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { buildGatedApp, catalogReadRoutes, guestReadFailures, HARNESS_ID, type GatedApp } from '@bigbluebam/permissions/testing';

// Every Bond read route enforces the read permission id the catalog defines
// for it, so the built-in role defaults decide who reads deals, contacts,
// companies, activities, pipelines and analytics, exactly as they decide
// writes. The built-in Guest group holds no Bond id: a guest gets 403 on
// every read. A viewer holds the read ids and passes the gate.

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
vi.mock('../src/lib/broadcast.js', () => ({ broadcastToPipeline: vi.fn(async () => undefined) }));

import activityRoutes from '../src/routes/activities.routes.js';
import analyticsRoutes from '../src/routes/analytics.routes.js';
import companyRoutes from '../src/routes/companies.routes.js';
import contactRoutes from '../src/routes/contacts.routes.js';
import customFieldRoutes from '../src/routes/custom-fields.routes.js';
import dealRoutes from '../src/routes/deals.routes.js';
import dedupeRoutes from '../src/routes/dedupe.routes.js';
import importRoutes from '../src/routes/imports.routes.js';
import pipelineRoutes from '../src/routes/pipelines.routes.js';
import scoringRoutes from '../src/routes/scoring.routes.js';
import userSettingsRoutes from '../src/routes/user-settings.routes.js';

const readIdByRoute = catalogReadRoutes('bond');

describe.each(['on', 'warn'] as const)('Bond read routes hold their gate (BBB_PERMISSIONS_ENFORCE=%s)', (mode) => {
  let g: GatedApp;

  beforeAll(async () => {
    g = await buildGatedApp({
      mode,
      decorate: (app) => app.decorate('redis', null),
      register: async (app) => {
        for (const r of [
          activityRoutes,
          analyticsRoutes,
          companyRoutes,
          contactRoutes,
          customFieldRoutes,
          dealRoutes,
          dedupeRoutes,
          importRoutes,
          pipelineRoutes,
          scoringRoutes,
          userSettingsRoutes,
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
    expect(reads.length).toBeGreaterThanOrEqual(31);
    for (const key of ['GET /deals', 'GET /contacts', 'GET /contacts/export', 'GET /analytics/forecast']) {
      expect(reads).toContain(key);
    }
  });

  it("a guest is denied every read route in this mode; in 'on' each enforces its catalog read id", async () => {
    expect(await guestReadFailures(g, readIdByRoute)).toEqual([]);
  });

  it('a viewer passes the read gate (the role default allows it)', async () => {
    g.setCaller('viewer');
    g.asked.length = 0;
    const res = await g.app.inject({ method: 'GET', url: `/deals/${HARNESS_ID}` });
    expect(g.asked).toContain('bond.deal.get');
    const err = (res.json() as { error?: { code?: string; details?: { required_role?: string }[] } }).error;
    expect(err?.code).not.toBe('PERMISSION_DENIED');
    expect(err?.details?.[0]?.required_role).toBeUndefined();
  });
});
