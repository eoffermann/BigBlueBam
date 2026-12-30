import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Bond's "own only" rule (lib/own-only.ts) covers writes as it covers
// reads. Below admin, a caller changes only the deals and contacts it owns:
// every write first checks that the record is the caller's own and answers
// 404 (as the read does) when it is not, before the service changes
// anything. Only org owners and admins give a record to another owner.
// requireCan is a no-op here, so this checks the owner rule on its own.

const ORG = '51515151-5151-4515-8515-515151515151';
const CALLER = '52525252-5252-4525-8525-525252525252';
const COLLEAGUE = '53535353-5353-4535-8535-535353535353';
const ID = '54545454-5454-4545-8545-545454545454';
const OTHER_ID = '55555555-5555-4555-8555-555555555555';

class NotFound extends Error {
  statusCode = 404;
  code = 'NOT_FOUND';
}

const svc = vi.hoisted(() => {
  const deal = { id: 'd', pipeline_id: 'p', stage_id: 's' };
  return {
    deal: {
      assertDealOwnedBy: vi.fn(async () => undefined),
      getDeal: vi.fn(async () => deal),
      updateDeal: vi.fn(async () => deal),
      deleteDeal: vi.fn(async () => undefined),
      restoreDeal: vi.fn(async () => deal),
      moveDealStage: vi.fn(async () => deal),
      closeDealWon: vi.fn(async () => deal),
      closeDealLost: vi.fn(async () => deal),
      duplicateDeal: vi.fn(async () => deal),
      addDealContact: vi.fn(async () => ({})),
      removeDealContact: vi.fn(async () => undefined),
      createDeal: vi.fn(async () => deal),
    },
    contact: {
      assertContactOwnedBy: vi.fn(async () => undefined),
      updateContact: vi.fn(async () => ({ id: 'c' })),
      deleteContact: vi.fn(async () => undefined),
      restoreContact: vi.fn(async () => ({ id: 'c' })),
      mergeContacts: vi.fn(async () => ({ id: 'c' })),
      createContact: vi.fn(async () => ({ id: 'c' })),
    },
    upsert: { upsertContactByEmail: vi.fn(async () => ({ data: {}, created: true })) },
    company: { getCompany: vi.fn(async () => ({ id: 'co' })) },
    activity: {
      listActivities: vi.fn(async () => ({ data: [] })),
      getActivity: vi.fn(async () => ({})),
      createActivity: vi.fn(async () => ({})),
      updateActivity: vi.fn(async () => ({})),
      deleteActivity: vi.fn(async () => undefined),
    },
    analytics: { staleDeals: vi.fn(async () => ({ stale_deals: [], count: 0 })) },
    scoring: {
      listScoringRules: vi.fn(async () => []),
      createScoringRule: vi.fn(async () => ({})),
      updateScoringRule: vi.fn(async () => ({})),
      deleteScoringRule: vi.fn(async () => undefined),
      scoreContact: vi.fn(async () => ({ contact_id: 'c', lead_score: 10 })),
    },
  };
});

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/services/deal.service.js', () => svc.deal);
vi.mock('../src/services/contact.service.js', () => svc.contact);
vi.mock('../src/services/contact-upsert.service.js', () => svc.upsert);
vi.mock('../src/services/company.service.js', () => svc.company);
vi.mock('../src/services/activity.service.js', () => svc.activity);
vi.mock('../src/services/analytics.service.js', () => svc.analytics);
vi.mock('../src/services/scoring.service.js', () => svc.scoring);
vi.mock('../src/lib/broadcast.js', () => ({ broadcastToPipeline: vi.fn(async () => undefined) }));

import dealRoutes from '../src/routes/deals.routes.js';
import contactRoutes from '../src/routes/contacts.routes.js';
import companyRoutes from '../src/routes/companies.routes.js';
import activityRoutes from '../src/routes/activities.routes.js';
import analyticsRoutes from '../src/routes/analytics.routes.js';
import scoringRoutes from '../src/routes/scoring.routes.js';

let currentRole = 'member';

type Step = {
  method: 'POST' | 'PATCH' | 'DELETE';
  url: string;
  payload?: Record<string, unknown>;
  /** The service write the route must not reach when the owner check fails. */
  write: ReturnType<typeof vi.fn>;
  /** The owner check the route runs first. */
  check: ReturnType<typeof vi.fn>;
};

const STEPS: Step[] = [
  { method: 'PATCH', url: `/deals/${ID}`, payload: { name: 'x' }, write: svc.deal.updateDeal, check: svc.deal.assertDealOwnedBy },
  { method: 'DELETE', url: `/deals/${ID}`, write: svc.deal.deleteDeal, check: svc.deal.getDeal },
  { method: 'POST', url: `/deals/${ID}/restore`, write: svc.deal.restoreDeal, check: svc.deal.assertDealOwnedBy },
  { method: 'PATCH', url: `/deals/${ID}/stage`, payload: { stage_id: OTHER_ID }, write: svc.deal.moveDealStage, check: svc.deal.assertDealOwnedBy },
  { method: 'POST', url: `/deals/${ID}/won`, payload: {}, write: svc.deal.closeDealWon, check: svc.deal.assertDealOwnedBy },
  { method: 'POST', url: `/deals/${ID}/lost`, payload: {}, write: svc.deal.closeDealLost, check: svc.deal.assertDealOwnedBy },
  { method: 'POST', url: `/deals/${ID}/duplicate`, write: svc.deal.duplicateDeal, check: svc.deal.assertDealOwnedBy },
  { method: 'POST', url: `/deals/${ID}/contacts`, payload: { contact_id: OTHER_ID }, write: svc.deal.addDealContact, check: svc.deal.assertDealOwnedBy },
  { method: 'DELETE', url: `/deals/${ID}/contacts/${OTHER_ID}`, write: svc.deal.removeDealContact, check: svc.deal.assertDealOwnedBy },
  { method: 'PATCH', url: `/contacts/${ID}`, payload: { title: 'x' }, write: svc.contact.updateContact, check: svc.contact.assertContactOwnedBy },
  { method: 'DELETE', url: `/contacts/${ID}`, write: svc.contact.deleteContact, check: svc.contact.assertContactOwnedBy },
  { method: 'POST', url: `/contacts/${ID}/restore`, write: svc.contact.restoreContact, check: svc.contact.assertContactOwnedBy },
  { method: 'POST', url: `/contacts/${ID}/merge`, payload: { source_id: OTHER_ID }, write: svc.contact.mergeContacts, check: svc.contact.assertContactOwnedBy },
  { method: 'POST', url: '/scoring/recalculate', payload: { contact_id: ID }, write: svc.scoring.scoreContact, check: svc.contact.assertContactOwnedBy },
];

describe("Bond writes apply the own-only rule", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorate('redis', null);
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: CALLER,
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    app.setErrorHandler((err: any, _req, reply) => {
      reply.status(err.statusCode ?? 500).send({ error: { code: err.code ?? 'INTERNAL', message: err.message } });
    });
    for (const r of [dealRoutes, contactRoutes, companyRoutes, activityRoutes, analyticsRoutes, scoringRoutes]) await app.register(r);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    currentRole = 'member';
  });

  for (const step of STEPS) {
    const label = `${step.method} ${step.url.replaceAll(ID, ':id').replaceAll(OTHER_ID, ':other')}`;

    it(`${label}: a member's write checks that it owns the record`, async () => {
      const res = await app.inject({ method: step.method, url: step.url, payload: step.payload });
      expect(res.statusCode, res.body).toBeLessThan(300);
      expect(step.check.mock.calls[0]?.slice(0, 3)).toEqual([ID, ORG, CALLER]);
      expect(step.write).toHaveBeenCalledTimes(1);
    });

    it(`${label}: a colleague's record is not found and is not changed`, async () => {
      step.check.mockImplementationOnce(async () => {
        throw new NotFound('not found');
      });
      const res = await app.inject({ method: step.method, url: step.url, payload: step.payload });
      expect(res.statusCode).toBe(404);
      expect(step.write).not.toHaveBeenCalled();
    });

    it(`${label}: an admin's write is not limited to its own records`, async () => {
      currentRole = 'admin';
      const res = await app.inject({ method: step.method, url: step.url, payload: step.payload });
      expect(res.statusCode, res.body).toBeLessThan(300);
      expect(step.check.mock.calls[0]![2]).toBeUndefined();
    });
  }

  it("a merge checks that the member owns both contacts", async () => {
    await app.inject({ method: 'POST', url: `/contacts/${ID}/merge`, payload: { source_id: OTHER_ID } });
    expect(svc.contact.assertContactOwnedBy).toHaveBeenCalledWith(OTHER_ID, ORG, CALLER);
  });

  it("adding a contact to a deal checks that the member owns the contact too", async () => {
    await app.inject({ method: 'POST', url: `/deals/${ID}/contacts`, payload: { contact_id: OTHER_ID } });
    expect(svc.contact.assertContactOwnedBy).toHaveBeenCalledWith(OTHER_ID, ORG, CALLER);
  });

  for (const [method, url, write] of [
    ['PATCH', `/deals/${ID}`, svc.deal.updateDeal],
    ['PATCH', `/contacts/${ID}`, svc.contact.updateContact],
    ['POST', '/deals', svc.deal.createDeal],
    ['POST', '/contacts', svc.contact.createContact],
    ['POST', '/contacts/upsert', svc.upsert.upsertContactByEmail],
  ] as const) {
    it(`${method} ${url.replace(ID, ':id')}: only an admin assigns another owner`, async () => {
      const base =
        url === '/deals'
          ? { name: 'Deal', pipeline_id: OTHER_ID, stage_id: OTHER_ID }
          : url === '/contacts/upsert'
            ? { email: 'skipper@example.com' }
            : {};
      const refused = await app.inject({ method, url, payload: { ...base, owner_id: COLLEAGUE } });
      expect(refused.statusCode).toBe(403);
      expect(write).not.toHaveBeenCalled();

      const own = await app.inject({ method, url, payload: { ...base, owner_id: CALLER } });
      expect(own.statusCode, own.body).toBeLessThan(300);

      currentRole = 'admin';
      const byAdmin = await app.inject({ method, url, payload: { ...base, owner_id: COLLEAGUE } });
      expect(byAdmin.statusCode, byAdmin.body).toBeLessThan(300);
    });
  }

  it('the contact upsert matches only contacts the member owns', async () => {
    await app.inject({ method: 'POST', url: '/contacts/upsert', payload: { email: 'skipper@example.com' } });
    expect(svc.upsert.upsertContactByEmail.mock.calls[0]![3]).toBe(CALLER);
  });

  it('company detail, activities and stale deals pass the member as the owner filter', async () => {
    await app.inject({ method: 'GET', url: `/companies/${ID}` });
    expect(svc.company.getCompany).toHaveBeenCalledWith(ID, ORG, CALLER);

    await app.inject({ method: 'GET', url: `/activities?deal_id=${OTHER_ID}` });
    expect(svc.activity.listActivities.mock.calls[0]![0]).toMatchObject({ visibility_owner_id: CALLER });
    await app.inject({ method: 'GET', url: `/activities/${ID}` });
    expect(svc.activity.getActivity).toHaveBeenCalledWith(ID, ORG, CALLER);
    await app.inject({ method: 'PATCH', url: `/activities/${ID}`, payload: { subject: 'x' } });
    expect(svc.activity.updateActivity.mock.calls[0]![3]).toBe(CALLER);
    await app.inject({ method: 'DELETE', url: `/activities/${ID}` });
    expect(svc.activity.deleteActivity).toHaveBeenCalledWith(ID, ORG, CALLER);
    await app.inject({ method: 'POST', url: '/activities', payload: { deal_id: OTHER_ID, activity_type: 'note' } });
    expect(svc.activity.createActivity.mock.calls[0]![3]).toBe(CALLER);

    await app.inject({ method: 'GET', url: '/analytics/stale-deals' });
    expect(svc.analytics.staleDeals.mock.calls[0]![2]).toBe(CALLER);
  });
});
