import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Deleting a form submission is permanent. Viewers and guests never can; a
// member can delete submissions on forms they created; an org admin or owner
// can delete any. The route passes the caller's standing to the service.

const ORG = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1';
const CALLER = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2';
const SUB = 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3';

const { deleteSubmission } = vi.hoisted(() => ({ deleteSubmission: vi.fn(async () => ({ id: 'x' })) }));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/services/submission.service.js', () => ({ deleteSubmission }));
vi.mock('../src/lib/storage.js', () => ({ getFileStream: vi.fn() }));

import submissionRoutes from '../src/routes/submissions.routes.js';

let currentRole = 'viewer';

describe('DELETE /submissions/:id', () => {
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
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(submissionRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => deleteSubmission.mockClear());

  for (const role of ['viewer', 'guest']) {
    it(`an org ${role} cannot delete a submission`, async () => {
      currentRole = role;
      const res = await app.inject({ method: 'DELETE', url: `/submissions/${SUB}` });
      expect(res.statusCode).toBe(403);
      expect(deleteSubmission).not.toHaveBeenCalled();
    });
  }

  it('a member is passed to the service as limited to their own forms', async () => {
    currentRole = 'member';
    const res = await app.inject({ method: 'DELETE', url: `/submissions/${SUB}` });
    expect(res.statusCode).toBe(200);
    expect(deleteSubmission).toHaveBeenCalledWith(SUB, ORG, { id: CALLER, canDeleteAny: false });
  });

  it('an org admin is passed to the service as able to delete any', async () => {
    currentRole = 'admin';
    const res = await app.inject({ method: 'DELETE', url: `/submissions/${SUB}` });
    expect(res.statusCode).toBe(200);
    expect(deleteSubmission).toHaveBeenCalledWith(SUB, ORG, { id: CALLER, canDeleteAny: true });
  });
});
