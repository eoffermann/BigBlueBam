import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Bond's "own only" rule: an org owner or admin (or a SuperUser) sees every
// deal and contact in the org; every other role, the guest included, sees
// only the deals and contacts it owns. The rule holds for every read that
// returns deals or contacts: list, detail, search, export, duplicates,
// stage history, related records, deal contacts and activities, and a
// company's contacts and deals. requireCan is a no-op here (as in 'warn'
// mode), so this checks the row filter and the org-viewer floor the read
// routes carry in every mode (a guest is refused before the filter).

const ORG = '81818181-8181-4818-8818-818181818181';
const CALLER = '82828282-8282-4828-8828-828282828282';
const ID = '83838383-8383-4838-8838-838383838383';

const svc = vi.hoisted(() => ({
  deal: {
    listDeals: vi.fn(async () => ({ data: [], total: 0 })),
    getDeal: vi.fn(async () => ({ id: 'd', pipeline_id: 'p' })),
    getDealStageHistory: vi.fn(async () => []),
    listDealContacts: vi.fn(async () => []),
  },
  contact: {
    listContacts: vi.fn(async () => ({ data: [], total: 0 })),
    getContact: vi.fn(async () => ({ id: 'c' })),
    searchContacts: vi.fn(async () => []),
    exportContacts: vi.fn(async () => []),
  },
  company: {
    getCompanyContacts: vi.fn(async () => []),
    getCompanyDeals: vi.fn(async () => ({ data: [], total: 0 })),
  },
  dedupe: { findDuplicateContacts: vi.fn(async () => ({ data: [] })) },
  activity: { listActivities: vi.fn(async () => ({ data: [] })) },
}));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', BBB_API_INTERNAL_URL: 'http://api:4000' },
}));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/services/deal.service.js', () => svc.deal);
vi.mock('../src/services/contact.service.js', () => svc.contact);
vi.mock('../src/services/contact-upsert.service.js', () => ({}));
vi.mock('../src/services/company.service.js', () => svc.company);
vi.mock('../src/services/dedupe.service.js', () => svc.dedupe);
vi.mock('../src/services/activity.service.js', () => svc.activity);
vi.mock('../src/lib/broadcast.js', () => ({ broadcastToPipeline: vi.fn(async () => undefined) }));

import dealRoutes from '../src/routes/deals.routes.js';
import contactRoutes from '../src/routes/contacts.routes.js';
import companyRoutes from '../src/routes/companies.routes.js';
import dedupeRoutes from '../src/routes/dedupe.routes.js';

let currentRole = 'guest';

/** The owner filter each read passed to its service, by route. */
function ownerFilters(): Record<string, unknown> {
  const arg = (fn: ReturnType<typeof vi.fn>, i: number) => fn.mock.calls.at(-1)?.[i];
  return {
    'GET /deals': (arg(svc.deal.listDeals, 0) as { visibility_owner_id?: string })?.visibility_owner_id,
    'GET /deals/:id': arg(svc.deal.getDeal, 2),
    'GET /deals/:id/stage-history': arg(svc.deal.getDealStageHistory, 2),
    'GET /deals/:id/contacts': arg(svc.deal.listDealContacts, 2),
    'GET /contacts': (arg(svc.contact.listContacts, 0) as { visibility_owner_id?: string })?.visibility_owner_id,
    'GET /contacts/:id': arg(svc.contact.getContact, 2),
    'GET /contacts/search': arg(svc.contact.searchContacts, 3),
    'GET /contacts/export': (arg(svc.contact.exportContacts, 1) as { visibility_owner_id?: string } | undefined)
      ?.visibility_owner_id,
    'GET /contacts/:id/duplicates': (arg(svc.dedupe.findDuplicateContacts, 0) as { visibility_owner_id?: string })
      ?.visibility_owner_id,
    'GET /companies/:id/contacts': arg(svc.company.getCompanyContacts, 2),
    'GET /companies/:id/deals': (arg(svc.company.getCompanyDeals, 2) as { visibility_owner_id?: string })
      ?.visibility_owner_id,
  };
}

const URLS = [
  '/deals',
  `/deals/${ID}`,
  `/deals/${ID}/stage-history`,
  `/deals/${ID}/contacts`,
  `/deals/${ID}/activities`,
  '/contacts',
  `/contacts/${ID}`,
  '/contacts/search?q=ann',
  '/contacts/export',
  `/contacts/${ID}/duplicates`,
  `/companies/${ID}/contacts`,
  `/companies/${ID}/deals`,
];

describe('Bond own-only visibility covers every role below admin, guests included', () => {
  let app: FastifyInstance;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 404 })) as unknown as typeof fetch;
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
    await app.register(dealRoutes);
    await app.register(contactRoutes);
    await app.register(companyRoutes);
    await app.register(dedupeRoutes);
    await app.ready();
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await app.close();
  });
  beforeEach(() => vi.clearAllMocks());

  // The read routes carry requireOrgRole('viewer'), so a guest never
  // reaches the row filter, whatever the enforcement mode or its grants.
  it('an org guest is refused every read by the org-viewer floor', async () => {
    currentRole = 'guest';
    for (const url of URLS) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(403);
      expect((res.json() as { error: { details: { required_role?: string }[] } }).error.details[0]?.required_role, url).toBe('viewer');
    }
    expect(svc.deal.listDeals).not.toHaveBeenCalled();
    expect(svc.contact.listContacts).not.toHaveBeenCalled();
  });

  it('the own-only filter itself restricts a guest or an unknown role, too', async () => {
    const { ownOnlyOwnerId } = await import('../src/lib/own-only.js');
    for (const role of ['guest', 'something-new', null]) {
      expect(ownOnlyOwnerId({ id: CALLER, role, is_superuser: false })).toBe(CALLER);
    }
    expect(ownOnlyOwnerId({ id: CALLER, role: 'admin', is_superuser: false })).toBeUndefined();
  });

  for (const role of ['viewer', 'member']) {
    it(`an org ${role} reads only the deals and contacts it owns`, async () => {
      currentRole = role;
      for (const url of URLS) {
        const res = await app.inject({ method: 'GET', url });
        expect(res.statusCode, url).toBe(200);
      }
      const filters = ownerFilters();
      for (const [route, owner] of Object.entries(filters)) {
        expect(owner, route).toBe(CALLER);
      }
      // A deal's activity timeline is behind the same owner check as the deal.
      vi.clearAllMocks();
      await app.inject({ method: 'GET', url: `/deals/${ID}/activities` });
      expect(svc.deal.getDeal).toHaveBeenCalledWith(ID, ORG, CALLER);
    });
  }

  for (const role of ['admin', 'owner']) {
    it(`an org ${role} reads every deal and contact`, async () => {
      currentRole = role;
      for (const url of URLS) {
        const res = await app.inject({ method: 'GET', url });
        expect(res.statusCode, url).toBe(200);
      }
      for (const [route, owner] of Object.entries(ownerFilters())) {
        expect(owner, route).toBeUndefined();
      }
    });
  }
});
