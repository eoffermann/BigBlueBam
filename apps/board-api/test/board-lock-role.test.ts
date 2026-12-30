import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Locking a board keeps everyone but its creator and org admins/owners from
// editing it, so only they can lock or unlock it. An edit collaborator passes
// the edit-access check but cannot toggle the lock.

const ORG = 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1';
const CREATOR = 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2';
const COLLAB = 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3';
const BOARD = 'c4c4c4c4-c4c4-4c4c-8c4c-c4c4c4c4c4c4';

const { toggleLock } = vi.hoisted(() => ({
  toggleLock: vi.fn(async (id: string) => ({
    board: { id, locked: true, updated_at: new Date() },
    previousLocked: false,
  })),
}));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/middleware/authorize.js', () => ({
  requireBoardAccess: () => async () => {},
  // Edit access granted (creator, admin or edit collaborator); loads the board.
  requireBoardEditAccess: () => async (request: any) => {
    request.board = {
      id: 'c4c4c4c4-c4c4-4c4c-8c4c-c4c4c4c4c4c4',
      organization_id: 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1',
      created_by: 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2',
      locked: false,
    };
  },
}));
vi.mock('../src/middleware/dual-read.js', () => ({ shadowOnly: () => async () => {} }));
vi.mock('../src/services/board.service.js', () => ({ toggleLock }));
vi.mock('../src/lib/bolt-events.js', () => ({
  publishBoltEvent: vi.fn(),
  buildBoardEventPayload: vi.fn(async () => ({})),
}));

import boardRoutes from '../src/routes/board.routes.js';

let current = { id: COLLAB, role: 'member', is_superuser: false };

describe('POST /boards/:id/lock', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = { ...current, org_id: ORG, active_org_id: ORG, api_key_scope: null };
    });
    await app.register(boardRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => toggleLock.mockClear());

  it('an edit collaborator cannot lock the board', async () => {
    current = { id: COLLAB, role: 'member', is_superuser: false };
    const res = await app.inject({ method: 'POST', url: `/boards/${BOARD}/lock` });
    expect(res.statusCode).toBe(403);
    expect(toggleLock).not.toHaveBeenCalled();
  });

  it('the board creator can lock the board', async () => {
    current = { id: CREATOR, role: 'member', is_superuser: false };
    const res = await app.inject({ method: 'POST', url: `/boards/${BOARD}/lock` });
    expect(res.statusCode).toBe(200);
    expect(toggleLock).toHaveBeenCalledTimes(1);
  });

  it('an org admin can lock any board', async () => {
    current = { id: COLLAB, role: 'admin', is_superuser: false };
    const res = await app.inject({ method: 'POST', url: `/boards/${BOARD}/lock` });
    expect(res.statusCode).toBe(200);
    expect(toggleLock).toHaveBeenCalledTimes(1);
  });
});
