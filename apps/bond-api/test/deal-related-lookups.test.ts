import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// GET /deals/:id/related lists the Bill invoices and Book events linked to
// a deal. It reads them from Bill's GET /v1/invoices and Book's
// GET /v1/events, the apps' ordinary list routes, sending the caller's own
// credentials and active org, so each app's org scoping and visibility
// apply. It calls no /internal/ route and sends no internal secret.

const ORG = '91919191-9191-4919-8919-919191919191';
const CALLER = '92929292-9292-4929-8929-929292929292';
const DEAL = '93939393-9393-4939-8939-939393939393';

const svc = vi.hoisted(() => ({
  getDeal: vi.fn(async () => ({ id: '93939393-9393-4939-8939-939393939393', pipeline_id: 'p' })),
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    BILL_API_INTERNAL_URL: 'http://bill-api:4014',
    BOOK_API_INTERNAL_URL: 'http://book-api:4012/',
    INTERNAL_SERVICE_SECRET: 's'.repeat(40),
  },
}));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/services/deal.service.js', () => ({ getDeal: svc.getDeal }));
vi.mock('../src/services/contact.service.js', () => ({}));
vi.mock('../src/lib/broadcast.js', () => ({ broadcastToPipeline: vi.fn(async () => undefined) }));

import dealRoutes from '../src/routes/deals.routes.js';

type Call = { url: string; headers: Record<string, string> };
const calls: Call[] = [];

function peerFetch() {
  return vi.fn(async (input: unknown, init?: { headers?: Record<string, string> }) => {
    const url = String(input);
    calls.push({ url, headers: { ...(init?.headers ?? {}) } });
    if (url.startsWith('http://bill-api:4014/v1/invoices')) {
      return new Response(
        JSON.stringify({
          data: [{ id: 'inv-1', invoice_number: 'INV-0042', status: 'sent', total: 125000, bond_deal_id: DEAL }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.startsWith('http://book-api:4012/v1/events')) {
      return new Response(
        JSON.stringify({
          data: [{ id: 'ev-1', title: 'Kickoff call', start_at: '2026-12-01T10:00:00.000Z' }],
          total: 1,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('{}', { status: 404 });
  });
}

describe('GET /deals/:id/related reads Bill and Book list routes as the caller', () => {
  let app: FastifyInstance;
  const realFetch = globalThis.fetch;
  let role = 'member';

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
        role,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(dealRoutes);
    await app.ready();
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await app.close();
  });
  beforeEach(() => {
    calls.length = 0;
    role = 'member';
    svc.getDeal.mockClear();
    globalThis.fetch = peerFetch() as unknown as typeof fetch;
  });

  it('asks Bill for invoices on the deal and Book for events linked to it', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/deals/${DEAL}/related`,
      headers: { cookie: 'session=abc123' },
    });
    expect(res.statusCode).toBe(200);
    const urls = calls.map((c) => c.url).sort();
    expect(urls).toEqual([
      `http://bill-api:4014/v1/invoices?bond_deal_id=${DEAL}`,
      `http://book-api:4012/v1/events?linked_entity_type=bond_deal&linked_entity_id=${DEAL}`,
    ]);
    expect(calls.some((c) => c.url.includes('/internal/'))).toBe(false);
  });

  it('sends the caller session cookie and active org, and no internal secret', async () => {
    await app.inject({
      method: 'GET',
      url: `/deals/${DEAL}/related`,
      headers: { cookie: 'session=abc123' },
    });
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.headers.cookie, c.url).toBe('session=abc123');
      expect(c.headers['x-org-id'], c.url).toBe(ORG);
      expect(c.headers['x-internal-secret'], c.url).toBeUndefined();
      expect(c.headers['x-internal-service-secret'], c.url).toBeUndefined();
    }
  });

  it('forwards an API key caller Authorization header', async () => {
    await app.inject({
      method: 'GET',
      url: `/deals/${DEAL}/related`,
      headers: { authorization: 'Bearer bbam_testkey' },
    });
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.headers.authorization, c.url).toBe('Bearer bbam_testkey');
      expect(c.headers.cookie, c.url).toBeUndefined();
    }
  });

  it('returns the linked invoices and events in the shape the deal page renders', async () => {
    const res = await app.inject({ method: 'GET', url: `/deals/${DEAL}/related` });
    expect(res.json()).toEqual({
      data: {
        invoices: [{ id: 'inv-1', number: 'INV-0042', status: 'sent', total: 125000 }],
        events: [{ id: 'ev-1', title: 'Kickoff call', start_at: '2026-12-01T10:00:00.000Z' }],
      },
    });
  });

  it('returns empty sections when Bill or Book refuses the caller', async () => {
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 403 })) as unknown as typeof fetch;
    const res = await app.inject({ method: 'GET', url: `/deals/${DEAL}/related` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { invoices: [], events: [] } });
  });

  it('makes no lookup for a deal the caller cannot see', async () => {
    svc.getDeal.mockResolvedValueOnce(null as never);
    const res = await app.inject({ method: 'GET', url: `/deals/${DEAL}/related` });
    expect(res.statusCode).toBe(404);
    expect(calls).toHaveLength(0);
  });
});
