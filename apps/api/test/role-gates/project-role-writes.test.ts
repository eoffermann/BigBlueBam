import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// Project membership lets a caller read a project. Changing project content
// also needs a project role of member or admin and an org role of member,
// admin or owner: the org viewer role is read-only, project viewers are
// read-only, and org guests may only comment. Viewers and guests never
// create projects, and only people in the project's org can be added to it.

vi.mock('../../src/db/index.js', async () => {
  const m = await import('../helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../../src/env.js', async () => {
  const m = await import('../helpers/table-mock-db.js');
  return { env: m.testEnv };
});
const svc = vi.hoisted(() => ({
  createProject: vi.fn(async (orgId: string, data: { name: string }) => ({ id: 'new-project', org_id: orgId, name: data.name })),
  addProjectMember: vi.fn(async (projectId: string, userId: string, role: string) => ({ project_id: projectId, user_id: userId, role })),
  getProjectOrgAndMemberIds: vi.fn(async () => ({ org_id: '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a', user_ids: [] })),
  isOrgMember: vi.fn(async (): Promise<boolean> => true),
}));
vi.mock('../../src/services/project.service.js', () => ({
  createProject: svc.createProject,
  addProjectMember: svc.addProjectMember,
  getProjectOrgAndMemberIds: svc.getProjectOrgAndMemberIds,
}));
vi.mock('../../src/services/org.service.js', () => ({
  getOrganizationCached: vi.fn(async () => ({ id: 'org', settings: {} })),
  isOrgMember: svc.isOrgMember,
}));
vi.mock('../../src/lib/cache.js', () => ({
  cacheGetOrSet: vi.fn(async (_r: unknown, _k: string, _t: number, fn: () => unknown) => fn()),
  cacheInvalidate: vi.fn(async () => undefined),
  CACHE_KEYS: { userProjects: (id: string) => `u:${id}` },
}));
vi.mock('../../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => undefined,
}));

import { resetMockDb, setRows, calls } from '../helpers/table-mock-db.js';
import { projectRoleAllows, type ProjectAccessLevel } from '../../src/middleware/authorize.js';
import phaseRoutes from '../../src/routes/phase.routes.js';
import projectRoutes from '../../src/routes/project.routes.js';

const ORG = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const PROJECT = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c';
const PHASE = '0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e';
const CALLER = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
const OTHER_USER = '1f1f1f1f-1f1f-4f1f-8f1f-1f1f1f1f1f1f';

describe('projectRoleAllows', () => {
  const cases: Array<[ProjectAccessLevel, string, string | null, boolean]> = [
    ['read', 'viewer', 'viewer', true],
    ['read', 'guest', 'member', true],
    ['read', 'owner', null, false],
    ['comment', 'guest', 'member', true],
    ['comment', 'viewer', 'member', false],
    ['comment', 'member', 'viewer', false],
    ['comment', 'member', 'member', true],
    ['write', 'member', 'member', true],
    ['write', 'owner', 'member', true],
    ['write', 'member', 'viewer', false],
    ['write', 'viewer', 'admin', false],
    ['write', 'guest', 'member', false],
    ['write', undefined as unknown as string, 'admin', false],
    ['admin', 'member', 'admin', true],
    ['admin', 'admin', 'member', false],
    ['admin', 'viewer', 'admin', false],
    ['admin', 'guest', 'admin', false],
  ];
  it.each(cases)('%s with org role %s and project role %s -> %s', (level, orgRole, projectRole, expected) => {
    expect(projectRoleAllows(level, orgRole, projectRole)).toBe(expected);
  });
});

let app: FastifyInstance;
let caller: { role: string; projectRole: string };

async function build() {
  app = Fastify({ logger: false });
  app.decorate('requireCan', () => async () => undefined);
  app.decorate('redis', {} as never);
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (req) => {
    (req as unknown as { user: unknown }).user = {
      id: CALLER,
      org_id: ORG,
      active_org_id: ORG,
      role: caller.role,
      is_superuser: false,
      api_key_scope: null,
    };
  });
  await app.register(phaseRoutes);
  await app.register(projectRoutes);
  await app.ready();
}

beforeEach(async () => {
  resetMockDb();
  vi.clearAllMocks();
  caller = { role: 'member', projectRole: 'member' };
  setRows('phases', [{ id: PHASE, project_id: PROJECT }]);
  setRows('projects', [{ id: PROJECT, org_id: ORG }]);
  setRows('project_memberships', () => [{ user_id: CALLER, role: caller.projectRole }]);
  setRows('tasks', []);
  await build();
});
afterEach(async () => {
  await app.close();
});

function writesMade() {
  return calls.filter((c) => c.op === 'insert' || c.op === 'update' || c.op === 'delete');
}

describe('project content writes check the caller roles', () => {
  it.each([
    ['viewer', 'viewer'],
    ['viewer', 'member'],
    ['member', 'viewer'],
    ['guest', 'member'],
  ])('org %s with project role %s cannot delete a phase', async (role, projectRole) => {
    caller = { role, projectRole };
    const res = await app.inject({ method: 'DELETE', url: `/phases/${PHASE}` });
    expect(res.statusCode).toBe(403);
    expect(writesMade()).toEqual([]);
  });

  it('an org viewer cannot create a phase', async () => {
    caller = { role: 'viewer', projectRole: 'member' };
    const res = await app.inject({
      method: 'POST',
      url: `/projects/${PROJECT}/phases`,
      payload: { name: 'Review', position: 1 },
    });
    expect(res.statusCode).toBe(403);
    expect(writesMade()).toEqual([]);
  });

  it('a project viewer still reads the phases', async () => {
    caller = { role: 'viewer', projectRole: 'viewer' };
    const res = await app.inject({ method: 'GET', url: `/projects/${PROJECT}/phases` });
    expect(res.statusCode).toBe(200);
  });

  it('a project admin deletes a phase', async () => {
    caller = { role: 'member', projectRole: 'admin' };
    const res = await app.inject({ method: 'DELETE', url: `/phases/${PHASE}` });
    expect(res.statusCode).toBe(200);
    expect(calls.some((c) => c.op === 'delete' && c.table === 'phases')).toBe(true);
  });

  it('someone outside the project gets 404, not 403', async () => {
    setRows('project_memberships', []);
    const res = await app.inject({ method: 'DELETE', url: `/phases/${PHASE}` });
    expect(res.statusCode).toBe(404);
  });
});

describe('creating projects and adding project members', () => {
  it.each(['viewer', 'guest'])('an org %s cannot create a project', async (role) => {
    caller = { role, projectRole: 'member' };
    const res = await app.inject({ method: 'POST', url: '/projects', payload: { name: 'P', task_id_prefix: 'PP' } });
    expect(res.statusCode).toBe(403);
    expect(svc.createProject).not.toHaveBeenCalled();
  });

  it('a member creates a project when the org allows it (the default)', async () => {
    const res = await app.inject({ method: 'POST', url: '/projects', payload: { name: 'P', task_id_prefix: 'PP' } });
    expect(res.statusCode).toBe(201);
    expect(svc.createProject).toHaveBeenCalled();
  });

  it('a project admin cannot add someone from outside the org', async () => {
    caller = { role: 'member', projectRole: 'admin' };
    svc.isOrgMember.mockResolvedValueOnce(false);
    const res = await app.inject({
      method: 'POST',
      url: `/projects/${PROJECT}/members`,
      payload: { user_id: OTHER_USER, role: 'member' },
    });
    expect(res.statusCode).toBe(400);
    expect(svc.addProjectMember).not.toHaveBeenCalled();
  });

  it('a project admin adds an org member', async () => {
    caller = { role: 'member', projectRole: 'admin' };
    const res = await app.inject({
      method: 'POST',
      url: `/projects/${PROJECT}/members`,
      payload: { user_id: OTHER_USER, role: 'member' },
    });
    expect(res.statusCode).toBe(201);
    expect(svc.isOrgMember).toHaveBeenCalledWith(ORG, OTHER_USER);
    expect(svc.addProjectMember).toHaveBeenCalled();
  });

  it('an org viewer who is a project admin cannot add members', async () => {
    caller = { role: 'viewer', projectRole: 'admin' };
    const res = await app.inject({
      method: 'POST',
      url: `/projects/${PROJECT}/members`,
      payload: { user_id: OTHER_USER, role: 'member' },
    });
    expect(res.statusCode).toBe(403);
    expect(svc.addProjectMember).not.toHaveBeenCalled();
  });
});
