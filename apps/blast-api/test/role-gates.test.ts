import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Sender domains are org-admin settings (docs/apps/blast/help.md). Sending
// or scheduling a campaign is marketer work: an org member or higher, never a
// read-only viewer or a guest. The routes check the org role themselves, next
// to requireCan, so the rule holds when requireCan does not block (a no-op
// here, as in 'warn' mode) and for browser sessions, which carry no API-key
// scope.

const ORG = '51515151-5151-4151-8151-515151515151';
const CAMPAIGN = '52525252-5252-4252-8252-525252525252';

const svc = vi.hoisted(() => ({
  addSenderDomain: vi.fn(async () => ({ id: 'd1' })),
  sendCampaign: vi.fn(async (id: string) => ({ id, status: 'sending' })),
  scheduleCampaign: vi.fn(async (id: string) => ({ id, status: 'scheduled' })),
}));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/services/sender-domain.service.js', () => ({ addSenderDomain: svc.addSenderDomain }));
vi.mock('../src/services/campaign.service.js', () => ({
  sendCampaign: svc.sendCampaign,
  scheduleCampaign: svc.scheduleCampaign,
}));
vi.mock('../src/services/analytics.service.js', () => ({}));
vi.mock('../src/lib/bolt-events.js', () => ({
  publishBoltEvent: vi.fn(),
  buildCampaignEventPayload: vi.fn(async () => ({})),
}));

import senderDomainRoutes from '../src/routes/sender-domains.routes.js';
import campaignRoutes from '../src/routes/campaigns.routes.js';

let currentRole = 'member';

describe('Blast routes check the org role', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: '53535353-5353-4353-8353-535353535353',
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(senderDomainRoutes);
    await app.register(campaignRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => vi.clearAllMocks());

  for (const role of ['viewer', 'guest', 'member']) {
    it(`an org ${role} cannot add a sender domain`, async () => {
      currentRole = role;
      const res = await app.inject({ method: 'POST', url: '/sender-domains', payload: { domain: 'mail.example.com' } });
      expect(res.statusCode).toBe(403);
      expect(svc.addSenderDomain).not.toHaveBeenCalled();
    });
  }

  it('an org admin can add a sender domain', async () => {
    currentRole = 'admin';
    const res = await app.inject({ method: 'POST', url: '/sender-domains', payload: { domain: 'mail.example.com' } });
    expect(res.statusCode).toBe(201);
    expect(svc.addSenderDomain).toHaveBeenCalledTimes(1);
  });

  for (const role of ['viewer', 'guest']) {
    it(`an org ${role} cannot send or schedule a campaign`, async () => {
      currentRole = role;
      const send = await app.inject({ method: 'POST', url: `/campaigns/${CAMPAIGN}/send` });
      expect(send.statusCode).toBe(403);
      const schedule = await app.inject({
        method: 'POST',
        url: `/campaigns/${CAMPAIGN}/schedule`,
        payload: { scheduled_at: '2030-01-01T09:00:00.000Z' },
      });
      expect(schedule.statusCode).toBe(403);
      expect(svc.sendCampaign).not.toHaveBeenCalled();
      expect(svc.scheduleCampaign).not.toHaveBeenCalled();
    });
  }

  for (const role of ['member', 'admin']) {
    it(`an org ${role} can send and schedule a campaign`, async () => {
      currentRole = role;
      const send = await app.inject({ method: 'POST', url: `/campaigns/${CAMPAIGN}/send` });
      expect(send.statusCode).toBe(200);
      const schedule = await app.inject({
        method: 'POST',
        url: `/campaigns/${CAMPAIGN}/schedule`,
        payload: { scheduled_at: '2030-01-01T09:00:00.000Z' },
      });
      expect(schedule.statusCode).toBe(200);
    });
  }
});
