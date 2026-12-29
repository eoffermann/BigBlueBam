import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Viewers and guests are read-only in Blast: they cannot create, change or
// delete campaigns, templates or segments, or pause or cancel a campaign.
// Members can. The routes check the org role themselves, next to requireCan
// (a no-op here, as in 'warn' mode).

const ORG = '71717171-7171-4171-8171-717171717171';
const ID = '72727272-7272-4272-8272-727272727272';

const svc = vi.hoisted(() => ({
  campaign: {
    deleteCampaign: vi.fn(async () => undefined),
    pauseCampaign: vi.fn(async (id: string) => ({ id, status: 'paused' })),
    cancelCampaign: vi.fn(async (id: string) => ({ id, status: 'cancelled' })),
  },
  template: { deleteTemplate: vi.fn(async () => undefined) },
  segment: { deleteSegment: vi.fn(async () => undefined) },
}));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/services/campaign.service.js', () => svc.campaign);
vi.mock('../src/services/analytics.service.js', () => ({}));
vi.mock('../src/services/template.service.js', () => svc.template);
vi.mock('../src/services/segment.service.js', () => svc.segment);
vi.mock('../src/lib/bolt-events.js', () => ({
  publishBoltEvent: vi.fn(),
  buildCampaignEventPayload: vi.fn(async () => ({})),
}));

import campaignRoutes from '../src/routes/campaigns.routes.js';
import templateRoutes from '../src/routes/templates.routes.js';
import segmentRoutes from '../src/routes/segments.routes.js';

let currentRole = 'viewer';

describe('Blast content writes check the org role', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: '73737373-7373-4373-8373-737373737373',
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(campaignRoutes);
    await app.register(templateRoutes);
    await app.register(segmentRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => vi.clearAllMocks());

  const steps: Array<{ method: 'POST' | 'DELETE'; url: string; fn: ReturnType<typeof vi.fn> }> = [
    { method: 'DELETE', url: `/campaigns/${ID}`, fn: svc.campaign.deleteCampaign },
    { method: 'POST', url: `/campaigns/${ID}/pause`, fn: svc.campaign.pauseCampaign },
    { method: 'POST', url: `/campaigns/${ID}/cancel`, fn: svc.campaign.cancelCampaign },
    { method: 'DELETE', url: `/templates/${ID}`, fn: svc.template.deleteTemplate },
    { method: 'DELETE', url: `/segments/${ID}`, fn: svc.segment.deleteSegment },
  ];

  for (const step of steps) {
    const label = `${step.method} ${step.url.replace(ID, ':id')}`;
    for (const role of ['viewer', 'guest']) {
      it(`${label} by an org ${role} is refused`, async () => {
        currentRole = role;
        const res = await app.inject({ method: step.method, url: step.url });
        expect(res.statusCode).toBe(403);
        expect(step.fn).not.toHaveBeenCalled();
      });
    }
    it(`${label} by an org member goes through`, async () => {
      currentRole = 'member';
      const res = await app.inject({ method: step.method, url: step.url });
      expect(res.statusCode).toBeLessThan(300);
      expect(step.fn).toHaveBeenCalledTimes(1);
    });
  }
});
