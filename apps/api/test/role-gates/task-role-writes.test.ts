import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// Task writes go through the project access rule (projectRoleAllows) on
// every route, including the two that check it by hand because the project
// comes from the body or from the listed tasks: POST /tasks/bulk and
// POST /v1/tasks/upsert-by-external-id. Viewers never change tasks, guests
// who are project members comment but do not edit, and org viewers do not
// comment.

vi.mock('../../src/db/index.js', async () => {
  const m = await import('../helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../../src/env.js', async () => {
  const m = await import('../helpers/table-mock-db.js');
  return { env: m.testEnv };
});
vi.mock('../../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => undefined,
}));
const svc = vi.hoisted(() => {
  class TaskError extends Error {
    statusCode = 400;
    code = 'TASK_ERROR';
  }
  return {
    TaskError,
    IncompleteSubtasksError: class extends Error {},
    TaskRelationSelfLoopError: class extends Error {},
    TaskRelationCycleError: class extends Error {},
    TaskUpsertError: class extends Error {},
    createTask: vi.fn(async (projectId: string) => ({ id: 'new-task', project_id: projectId })),
    updateTask: vi.fn(async (id: string) => ({ id })),
    deleteTask: vi.fn(async (id: string) => ({ id })),
    bulkOperations: vi.fn(async () => ({ updated: 1 })),
    addTaskParent: vi.fn(async () => ({ linked: true })),
    removeTaskParent: vi.fn(async () => ({ removed: true })),
    upsertTaskByExternalId: vi.fn(async () => ({ created: true, data: { id: 'up' } })),
  };
});
vi.mock('../../src/services/task.service.js', () => ({
  TaskError: svc.TaskError,
  IncompleteSubtasksError: svc.IncompleteSubtasksError,
  TaskRelationSelfLoopError: svc.TaskRelationSelfLoopError,
  TaskRelationCycleError: svc.TaskRelationCycleError,
  createTask: svc.createTask,
  updateTask: svc.updateTask,
  deleteTask: svc.deleteTask,
  bulkOperations: svc.bulkOperations,
  addTaskParent: svc.addTaskParent,
  removeTaskParent: svc.removeTaskParent,
  getTask: vi.fn(),
  getTaskByHumanId: vi.fn(),
  listTasks: vi.fn(),
  getBoardState: vi.fn(),
  listTaskParents: vi.fn(),
  listTaskSubtasks: vi.fn(),
  moveTask: vi.fn(),
}));
vi.mock('../../src/services/task-upsert.service.js', () => ({
  TaskUpsertError: svc.TaskUpsertError,
  upsertTaskByExternalId: svc.upsertTaskByExternalId,
}));
vi.mock('../../src/services/project.service.js', () => ({
  getProject: vi.fn(),
  getSprint: vi.fn(),
  getActiveSprint: vi.fn(),
}));
vi.mock('../../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn(async () => undefined) }));
vi.mock('../../src/services/bolt-event-enricher.service.js', () => ({
  enrichTask: vi.fn(async () => ({ task: {}, project: null, assignee: null })),
  loadActor: vi.fn(async () => null),
  loadOrg: vi.fn(async () => null),
}));
vi.mock('../../src/services/feed-queue.js', () => ({ feedFaninForTask: vi.fn(async () => undefined) }));

import { resetMockDb, setRows, calls } from '../helpers/table-mock-db.js';
import taskRoutes from '../../src/routes/task.routes.js';
import commentRoutes from '../../src/routes/comment.routes.js';

const ORG = '3a3a3a3a-3a3a-4a3a-8a3a-3a3a3a3a3a3a';
const PROJECT = '3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c';
const TASK = '3d3d3d3d-3d3d-4d3d-8d3d-3d3d3d3d3d3d';
const PHASE = '3e3e3e3e-3e3e-4e3e-8e3e-3e3e3e3e3e3e';
const CALLER = '3f3f3f3f-3f3f-4f3f-8f3f-3f3f3f3f3f3f';

let app: FastifyInstance;
let caller: { role: string; projectRole: string };

beforeEach(async () => {
  resetMockDb();
  vi.clearAllMocks();
  caller = { role: 'member', projectRole: 'member' };
  setRows('tasks', [{ id: TASK, project_id: PROJECT, title: 'Fix the gate' }]);
  setRows('projects', [{ id: PROJECT, org_id: ORG }]);
  setRows('project_memberships', () => [{ user_id: CALLER, role: caller.projectRole }]);

  app = Fastify({ logger: false });
  app.decorate('requireCan', () => async () => undefined);
  app.decorate('redis', {} as never);
  app.decorateRequest('user', null);
  app.decorateRequest('impersonator', null);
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
  await app.register(taskRoutes);
  await app.register(commentRoutes);
  await app.ready();
});
afterEach(async () => {
  await app.close();
});

function serviceWrites() {
  return [
    svc.createTask,
    svc.updateTask,
    svc.deleteTask,
    svc.bulkOperations,
    svc.upsertTaskByExternalId,
  ].reduce((n, f) => n + f.mock.calls.length, 0);
}

function dbWrites() {
  return calls.filter((c) => c.op === 'insert' || c.op === 'update' || c.op === 'delete');
}

const VIEWERS: Array<[string, string]> = [
  ['viewer', 'viewer'],
  ['viewer', 'member'],
  ['member', 'viewer'],
];

describe('viewers do not change tasks', () => {
  it.each(VIEWERS)('org %s with project role %s gets 403 on POST /tasks/bulk', async (role, projectRole) => {
    caller = { role, projectRole };
    const res = await app.inject({
      method: 'POST',
      url: '/tasks/bulk',
      payload: { task_ids: [TASK], operation: 'delete' },
    });
    expect(res.statusCode).toBe(403);
    expect(serviceWrites()).toBe(0);
  });

  it.each(VIEWERS)('org %s with project role %s gets 403 on the upsert', async (role, projectRole) => {
    caller = { role, projectRole };
    const res = await app.inject({
      method: 'POST',
      url: '/v1/tasks/upsert-by-external-id',
      payload: { project_id: PROJECT, external_id: 'ext-1', title: 'From outside' },
    });
    expect(res.statusCode).toBe(403);
    expect(serviceWrites()).toBe(0);
  });

  it.each(VIEWERS)('org %s with project role %s gets 403 on PATCH /tasks/:id', async (role, projectRole) => {
    caller = { role, projectRole };
    const res = await app.inject({ method: 'PATCH', url: `/tasks/${TASK}`, payload: { title: 'Renamed' } });
    expect(res.statusCode).toBe(403);
    expect(serviceWrites()).toBe(0);
  });

  it.each(VIEWERS)('org %s with project role %s gets 403 on DELETE /tasks/:id', async (role, projectRole) => {
    caller = { role, projectRole };
    const res = await app.inject({ method: 'DELETE', url: `/tasks/${TASK}` });
    expect(res.statusCode).toBe(403);
    expect(serviceWrites()).toBe(0);
  });

  it('a project viewer gets 403 on POST /projects/:id/tasks', async () => {
    caller = { role: 'member', projectRole: 'viewer' };
    const res = await app.inject({
      method: 'POST',
      url: `/projects/${PROJECT}/tasks`,
      payload: { title: 'New', phase_id: PHASE },
    });
    expect(res.statusCode).toBe(403);
    expect(serviceWrites()).toBe(0);
  });

  it('a caller outside the project gets 404 on the bulk route', async () => {
    setRows('project_memberships', []);
    const res = await app.inject({
      method: 'POST',
      url: '/tasks/bulk',
      payload: { task_ids: [TASK], operation: 'delete' },
    });
    expect(res.statusCode).toBe(404);
    expect(serviceWrites()).toBe(0);
  });
});

describe('guests comment but do not edit', () => {
  beforeEach(() => {
    caller = { role: 'guest', projectRole: 'member' };
  });

  it('a guest who is a project member comments on a task', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/tasks/${TASK}/comments`,
      payload: { body: 'Looks good from here' },
    });
    expect(res.statusCode).toBe(201);
    expect(calls.some((c) => c.op === 'insert' && c.table === 'comments')).toBe(true);
  });

  it('a guest who is a project member cannot edit the task', async () => {
    const res = await app.inject({ method: 'PATCH', url: `/tasks/${TASK}`, payload: { title: 'Renamed' } });
    expect(res.statusCode).toBe(403);
    expect(serviceWrites()).toBe(0);
  });

  it('a guest who is a project member cannot use the bulk route', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/tasks/bulk',
      payload: { task_ids: [TASK], operation: 'update', fields: { priority: 'high' } },
    });
    expect(res.statusCode).toBe(403);
    expect(serviceWrites()).toBe(0);
  });

  it.each([
    ['viewer', 'member'],
    ['member', 'viewer'],
  ])('org %s with project role %s cannot comment', async (role, projectRole) => {
    caller = { role, projectRole };
    const res = await app.inject({
      method: 'POST',
      url: `/tasks/${TASK}/comments`,
      payload: { body: 'Not allowed' },
    });
    expect(res.statusCode).toBe(403);
    expect(dbWrites()).toEqual([]);
  });
});

// A parent link changes the parent task too (its subtask list and count),
// so the caller needs write access to the parent's project as well.
describe('parent links need write access to the parent task project', () => {
  const OTHER_PROJECT = '4c4c4c4c-4c4c-4c4c-8c4c-4c4c4c4c4c4c';
  const FOREIGN_PROJECT = '5c5c5c5c-5c5c-4c5c-8c5c-5c5c5c5c5c5c';
  const PARENT = '4d4d4d4d-4d4d-4d4d-8d4d-4d4d4d4d4d4d';
  const FOREIGN_PARENT = '5d5d5d5d-5d5d-4d5d-8d5d-5d5d5d5d5d5d';
  let otherProjectRole: string | null;

  beforeEach(() => {
    otherProjectRole = 'viewer';
    const allTasks = [
      { id: TASK, project_id: PROJECT, title: 'Child' },
      { id: PARENT, project_id: OTHER_PROJECT, title: 'Parent elsewhere' },
      { id: FOREIGN_PARENT, project_id: FOREIGN_PROJECT, title: 'Parent in another org' },
    ];
    setRows('tasks', (call) => {
      const hit = allTasks.filter((t) => call.params.includes(t.id));
      return hit.length > 0 ? hit : [];
    });
    const allProjects = [
      { id: PROJECT, org_id: ORG },
      { id: OTHER_PROJECT, org_id: ORG },
      { id: FOREIGN_PROJECT, org_id: '6a6a6a6a-6a6a-4a6a-8a6a-6a6a6a6a6a6a' },
    ];
    setRows('projects', (call) => allProjects.filter((p) => call.params.includes(p.id)));
    setRows('project_memberships', (call) => {
      if (call.params.includes(OTHER_PROJECT)) {
        return otherProjectRole ? [{ user_id: CALLER, role: otherProjectRole }] : [];
      }
      if (call.params.includes(FOREIGN_PROJECT)) return [{ user_id: CALLER, role: 'admin' }];
      return [{ user_id: CALLER, role: caller.projectRole }];
    });
  });

  it('linking a parent in a project where the caller only reads is refused', async () => {
    const res = await app.inject({ method: 'POST', url: `/tasks/${TASK}/parents`, payload: { parent_task_id: PARENT } });
    expect(res.statusCode).toBe(403);
    expect(svc.addTaskParent).not.toHaveBeenCalled();
  });

  it('linking a parent in another org is not found', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/tasks/${TASK}/parents`,
      payload: { parent_task_id: FOREIGN_PARENT },
    });
    expect(res.statusCode).toBe(404);
    expect(svc.addTaskParent).not.toHaveBeenCalled();
  });

  it('unlinking a parent in a project where the caller only reads is refused', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/tasks/${TASK}/parents/${PARENT}` });
    expect(res.statusCode).toBe(403);
    expect(svc.removeTaskParent).not.toHaveBeenCalled();
  });

  it('PATCH cannot set a parent in a project where the caller only reads', async () => {
    const res = await app.inject({ method: 'PATCH', url: `/tasks/${TASK}`, payload: { parent_task_id: PARENT } });
    expect(res.statusCode).toBe(403);
    expect(svc.updateTask).not.toHaveBeenCalled();
  });

  it('a new task cannot be created under a parent the caller only reads', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/projects/${PROJECT}/tasks`,
      payload: { title: 'Sub', phase_id: PHASE, parent_task_id: PARENT },
    });
    expect(res.statusCode).toBe(403);
    expect(svc.createTask).not.toHaveBeenCalled();
  });

  it('the upsert cannot set a parent the caller only reads', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/tasks/upsert-by-external-id',
      payload: { project_id: PROJECT, external_id: 'ext-2', title: 'Sub', parent_task_id: PARENT },
    });
    expect(res.statusCode).toBe(403);
    expect(svc.upsertTaskByExternalId).not.toHaveBeenCalled();
  });

  it('a bulk update cannot set a parent the caller only reads', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/tasks/bulk',
      payload: { task_ids: [TASK], operation: 'update', fields: { parent_task_id: PARENT } },
    });
    expect(res.statusCode).toBe(403);
    expect(svc.bulkOperations).not.toHaveBeenCalled();
  });

  it('a member of both projects links the parent', async () => {
    otherProjectRole = 'member';
    const res = await app.inject({ method: 'POST', url: `/tasks/${TASK}/parents`, payload: { parent_task_id: PARENT } });
    expect(res.statusCode).toBe(200);
    expect(svc.addTaskParent).toHaveBeenCalledWith(TASK, PARENT, CALLER);
  });

  it('a member of both projects sets the parent through PATCH', async () => {
    otherProjectRole = 'member';
    const res = await app.inject({ method: 'PATCH', url: `/tasks/${TASK}`, payload: { parent_task_id: PARENT } });
    expect(res.statusCode).toBe(200);
    expect(svc.updateTask).toHaveBeenCalled();
  });
});

describe('project members change tasks', () => {
  it('a project member edits a task', async () => {
    const res = await app.inject({ method: 'PATCH', url: `/tasks/${TASK}`, payload: { title: 'Renamed' } });
    expect(res.statusCode).toBe(200);
    expect(svc.updateTask).toHaveBeenCalled();
  });

  it('a project member runs a bulk update', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/tasks/bulk',
      payload: { task_ids: [TASK], operation: 'update', fields: { priority: 'high' } },
    });
    expect(res.statusCode).toBe(200);
    expect(svc.bulkOperations).toHaveBeenCalled();
  });

  it('a project member upserts a task by external id', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/tasks/upsert-by-external-id',
      payload: { project_id: PROJECT, external_id: 'ext-1', title: 'From outside' },
    });
    expect(res.statusCode).toBe(201);
    expect(svc.upsertTaskByExternalId).toHaveBeenCalled();
  });

  it('a project member comments', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/tasks/${TASK}/comments`,
      payload: { body: 'On it' },
    });
    expect(res.statusCode).toBe(201);
  });
});
