import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Editing and deleting a key result needs an org member or higher and the
// same goal-access check creating one has (the key result's goal must be in
// the caller's org). Both hold when requireCan does not block (a no-op here,
// as in 'warn' mode).

const ORG = '71717171-7171-4717-8717-717171717171';
const OTHER_ORG = '72727272-7272-4727-8727-727272727272';
const KR = '73737373-7373-4737-8737-737373737373';

const state = vi.hoisted(() => ({ goalOrg: '71717171-7171-4717-8717-717171717171', found: true }));

const svc = vi.hoisted(() => ({
  updateKeyResult: vi.fn(async () => ({ id: '73737373-7373-4737-8737-737373737373', goal_id: 'g', current_value: '1', progress: '0' })),
  deleteKeyResult: vi.fn(async () => undefined),
  getKeyResultWithOrgCheck: vi.fn(async () => null),
}));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => {
  function chain(): any {
    const obj: any = {};
    for (const m of ['select', 'from', 'innerJoin', 'leftJoin', 'where', 'orderBy']) obj[m] = () => obj;
    obj.limit = async () =>
      state.found ? [{ goal: { id: '74747474-7474-4747-8747-747474747474', organization_id: state.goalOrg } }] : [];
    return obj;
  }
  return { db: { select: () => chain() }, connection: { end: vi.fn() } };
});
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/middleware/dual-read.js', () => ({ shadowOnly: () => async () => {} }));
vi.mock('../src/services/key-result.service.js', () => svc);
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));
vi.mock('../src/lib/bolt-event-enrich.js', () => ({
  buildGoalUrl: () => '',
  buildKeyResultUrl: () => '',
  loadActor: vi.fn(async () => ({ id: 'a', name: 'A', email: 'a@example.com' })),
  loadGoalById: vi.fn(async () => null),
  loadKeyResultById: vi.fn(async () => null),
  loadOrg: vi.fn(async () => ({ id: 'o', name: 'O', slug: 'o' })),
  loadOwner: vi.fn(async () => null),
  loadPeriod: vi.fn(async () => ({ id: '', name: null })),
}));

import keyResultRoutes from '../src/routes/key-results.js';

let currentRole = 'member';

describe('Bearing key-result edit and delete check the org role and goal access', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorate('redis', null as never);
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: '75757575-7575-4757-8757-757575757575',
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(keyResultRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    state.goalOrg = ORG;
    state.found = true;
  });

  for (const role of ['guest', 'viewer']) {
    it(`an org ${role} cannot edit or delete a key result`, async () => {
      currentRole = role;
      const patch = await app.inject({ method: 'PATCH', url: `/key-results/${KR}`, payload: { title: 'x' } });
      expect(patch.statusCode).toBe(403);
      expect(patch.json().error.details[0].required_role).toBe('member');
      const del = await app.inject({ method: 'DELETE', url: `/key-results/${KR}` });
      expect(del.statusCode).toBe(403);
      expect(svc.updateKeyResult).not.toHaveBeenCalled();
      expect(svc.deleteKeyResult).not.toHaveBeenCalled();
    });
  }

  it("a member gets 404 for a key result whose goal is in another org, before the service runs", async () => {
    currentRole = 'member';
    state.goalOrg = OTHER_ORG;
    const patch = await app.inject({ method: 'PATCH', url: `/key-results/${KR}`, payload: { title: 'x' } });
    expect(patch.statusCode).toBe(404);
    const del = await app.inject({ method: 'DELETE', url: `/key-results/${KR}` });
    expect(del.statusCode).toBe(404);
    expect(svc.updateKeyResult).not.toHaveBeenCalled();
    expect(svc.deleteKeyResult).not.toHaveBeenCalled();
  });

  it('a member gets 404 for a key result that does not exist', async () => {
    currentRole = 'member';
    state.found = false;
    const del = await app.inject({ method: 'DELETE', url: `/key-results/${KR}` });
    expect(del.statusCode).toBe(404);
    expect(svc.deleteKeyResult).not.toHaveBeenCalled();
  });

  it('a member edits and deletes a key result on a goal in their org', async () => {
    currentRole = 'member';
    const patch = await app.inject({ method: 'PATCH', url: `/key-results/${KR}`, payload: { title: 'x' } });
    expect(patch.statusCode).toBe(200);
    const del = await app.inject({ method: 'DELETE', url: `/key-results/${KR}` });
    expect(del.statusCode).toBe(204);
    expect(svc.updateKeyResult).toHaveBeenCalled();
    expect(svc.deleteKeyResult).toHaveBeenCalled();
  });
});
