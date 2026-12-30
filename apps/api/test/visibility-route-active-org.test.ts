import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// POST /v1/visibility/can_access answers only for the org the caller is
// acting in (its session's active org or its API key's org), whether the
// caller asks for itself or on behalf of another user.

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CALLER = 'c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0';
const HUMAN = 'd0d0d0d0-d0d0-4d0d-8d0d-d0d0d0d0d0d0';
const TASK = 'e0e0e0e0-e0e0-4e0e-8e0e-e0e0e0e0e0e0';

const { preflight } = vi.hoisted(() => ({ preflight: vi.fn() }));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/services/activity.service.js', () => ({ logActivity: vi.fn() }));
vi.mock('../src/services/visibility.service.js', () => ({
  preflightAccess: preflight,
  SUPPORTED_ENTITY_TYPES: ['bam.task'],
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => {},
  requireScope: () => async () => {},
}));
vi.mock('../src/middleware/dual-read.js', () => ({ shadowOnly: () => async () => {} }));

import visibilityRoutes from '../src/routes/visibility.routes.js';

describe('POST /v1/visibility/can_access is scoped to the active org', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    preflight.mockReset();
    preflight.mockResolvedValue({ allowed: true, reason: 'ok', entity_org_id: ORG_A });
    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = { id: CALLER, active_org_id: ORG_A };
    });
    await app.register(visibilityRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('passes the active org when the caller asks for itself', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/visibility/can_access',
      payload: { asker_user_id: CALLER, entity_type: 'bam.task', entity_id: TASK },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.allowed).toBe(true);
    expect(preflight).toHaveBeenCalledWith(CALLER, 'bam.task', TASK, { scopeOrgId: ORG_A });
  });

  it('passes the active org when the caller asks on behalf of another user', async () => {
    await app.inject({
      method: 'POST',
      url: '/v1/visibility/can_access',
      payload: { asker_user_id: HUMAN, entity_type: 'bam.task', entity_id: TASK },
    });
    expect(preflight).toHaveBeenCalledWith(HUMAN, 'bam.task', TASK, { scopeOrgId: ORG_A });
  });
});
