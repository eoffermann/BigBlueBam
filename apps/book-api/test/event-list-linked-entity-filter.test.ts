import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// GET /events accepts ?linked_entity_type=&linked_entity_id= and lists the
// events linked to that entity, still limited to the caller's org and to
// events the caller may see (viewer_id). Bond's deal "Related" panel reads
// a deal's events through this route with the caller's own credentials.

const ORG = '61616161-6161-4616-8616-616161616161';
const CALLER = '62626262-6262-4626-8626-626262626262';
const DEAL = '63636363-6363-4636-8636-636363636363';

const svc = vi.hoisted(() => ({
  listEvents: vi.fn(async () => ({ data: [], total: 0, limit: 100, offset: 0 })),
}));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', BBB_API_INTERNAL_URL: 'http://api:4000', PUBLIC_URL: 'http://localhost' },
}));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));
vi.mock('../src/lib/bolt-enrich.js', () => ({
  enrichEvent: vi.fn(async () => null),
  loadActor: vi.fn(async () => null),
  loadOrg: vi.fn(async () => null),
}));
vi.mock('../src/services/event.service.js', () => ({ listEvents: svc.listEvents }));

import eventRoutes from '../src/routes/events.routes.js';

describe('GET /events filters by linked entity', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: CALLER,
        org_id: ORG,
        active_org_id: ORG,
        role: 'viewer',
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(eventRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => svc.listEvents.mockClear());

  it('passes the linked entity to the list with the caller org and viewer', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/events?linked_entity_type=bond_deal&linked_entity_id=${DEAL}`,
    });
    expect(res.statusCode).toBe(200);
    expect(svc.listEvents).toHaveBeenCalledTimes(1);
    expect(svc.listEvents.mock.calls[0]![0]).toMatchObject({
      organization_id: ORG,
      viewer_id: CALLER,
      linked_entity_type: 'bond_deal',
      linked_entity_id: DEAL,
    });
  });

  it('lists without a linked-entity filter when none is given', async () => {
    await app.inject({ method: 'GET', url: '/events' });
    const arg = svc.listEvents.mock.calls[0]![0] as { linked_entity_type?: string; linked_entity_id?: string };
    expect(arg.linked_entity_type).toBeUndefined();
    expect(arg.linked_entity_id).toBeUndefined();
  });
});
