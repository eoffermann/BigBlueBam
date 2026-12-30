import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { buildGatedApp, catalogReadRoutes, guestReadFailures, HARNESS_ID, type GatedApp } from '@bigbluebam/permissions/testing';

// Every Blast read route enforces the read permission id the catalog
// (docs/permissions-action-manifest.json) defines for it, so the built-in
// role defaults decide who reads campaigns, recipients, segments, templates
// and analytics, exactly as they decide writes. The built-in Guest group
// holds no Blast id, so a guest gets 403 on every one of them; a viewer
// holds the read ids and passes. Tracking links stay public.

// Read-shaped POSTs the catalog files under their own (non-read) id.
const EXTRA: Record<string, string> = {
  'POST /segments/:id/count': 'blast.segment_count.create',
  'POST /segments/:id/evaluate': 'blast.segment_evaluate.create',
  'POST /templates/:id/preview': 'blast.template_preview.create',
};
// Token-gated public routes: no session, no permission check.
const PUBLIC_IDS = new Set(['blast.t_o.get', 'blast.t_c.get', 'blast.unsub.get']);

const tracking = vi.hoisted(() => ({
  processOpen: vi.fn(async () => ({ pixel: Buffer.from('GIF89a') })),
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    BBB_API_INTERNAL_URL: 'http://api:4000',
    BBB_PERMISSIONS_ENFORCE: 'on',
    TRACKING_BASE_URL: 'http://localhost',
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
vi.mock('../src/services/tracking.service.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  processOpen: tracking.processOpen,
}));

import campaignRoutes from '../src/routes/campaigns.routes.js';
import segmentRoutes from '../src/routes/segments.routes.js';
import templateRoutes from '../src/routes/templates.routes.js';
import analyticsRoutes from '../src/routes/analytics.routes.js';
import senderDomainRoutes from '../src/routes/sender-domains.routes.js';
import trackingRoutes from '../src/routes/tracking.routes.js';

const readIdByRoute = catalogReadRoutes('blast', EXTRA, PUBLIC_IDS);

describe.each(['on', 'warn'] as const)('Blast read routes hold their gate (BBB_PERMISSIONS_ENFORCE=%s)', (mode) => {
  let g: GatedApp;

  beforeAll(async () => {
    g = await buildGatedApp({
      mode,
      register: async (app) => {
        for (const r of [campaignRoutes, segmentRoutes, templateRoutes, analyticsRoutes, senderDomainRoutes, trackingRoutes]) {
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
    expect(reads.length).toBeGreaterThanOrEqual(17);
    for (const key of ['GET /campaigns/:id/recipients', 'GET /segments/:id/preview', 'GET /campaigns']) {
      expect(reads).toContain(key);
    }
    for (const key of ['GET /t/o/:token', 'GET /t/c/:token', 'GET /unsub/:token']) {
      expect(reads).not.toContain(key);
    }
  });

  it("a guest is denied every read route in this mode; in 'on' each enforces its catalog read id", async () => {
    expect(await guestReadFailures(g, readIdByRoute)).toEqual([]);
  });

  it('a viewer passes the read gate (the role default allows it)', async () => {
    g.setCaller('viewer');
    g.asked.length = 0;
    const res = await g.app.inject({ method: 'GET', url: `/campaigns/${HARNESS_ID}/recipients` });
    expect(g.asked).toContain('blast.campaign_recipient.get');
    const err = (res.json() as { error?: { code?: string; details?: { required_role?: string }[] } }).error;
    expect(err?.code).not.toBe('PERMISSION_DENIED');
    expect(err?.details?.[0]?.required_role).toBeUndefined();
  });

  it('the tracking pixel stays public: no session and no permission check', async () => {
    g.setCaller(null);
    g.asked.length = 0;
    const res = await g.app.inject({ method: 'GET', url: '/t/o/sometoken' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('image/gif');
    expect(g.asked).toEqual([]);
  });
});
