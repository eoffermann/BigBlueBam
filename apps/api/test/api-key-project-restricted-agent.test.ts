import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { createHash } from 'node:crypto';

// A service account whose key is restricted to project P keeps working
// through MCP:
//  - the MCP PolicyGate check (POST /v1/agent-policies/:id/check) answers
//    for the key's own account, and only for it;
//  - POST /v1/agents/heartbeat works, and POST /v1/agents/self-report works
//    for project P only;
//  - GET /projects lists only the key's projects (used to resolve project
//    names), and GET /tasks/by-ref/:ref resolves tasks in project P only.

vi.mock('argon2', () => ({
  default: { verify: vi.fn(async (hash: string, token: string) => hash === `hash:${token}`), hash: vi.fn() },
}));
vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: m.testEnv };
});
vi.mock('../src/middleware/dual-read.js', () => ({ shadowOnly: () => async () => undefined }));

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AGENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_AGENT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PROJECT_P = '11111111-1111-4111-8111-111111111111';
const PROJECT_Q = '22222222-2222-4222-8222-222222222222';
const TOKEN = 'bbam_svc_restricted_agent_key_value_0000';

const { checkPolicy, listProjects, getTaskByHumanId } = vi.hoisted(() => ({
  checkPolicy: vi.fn(async (agentUserId: string) => ({ allowed: true, agent_user_id: agentUserId })),
  listProjects: vi.fn(async () => [
    { id: '11111111-1111-4111-8111-111111111111', name: 'Rescue' },
    { id: '22222222-2222-4222-8222-222222222222', name: 'Luau' },
  ]),
  getTaskByHumanId: vi.fn(async (humanId: string) => ({
    id: humanId === 'RES-1' ? 'task-in-p' : 'task-in-q',
    project_id: humanId === 'RES-1' ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222',
    human_id: humanId,
    title: 't',
  })),
}));
vi.mock('../src/services/agent-policy.service.js', () => ({
  checkPolicy,
  getPolicy: vi.fn(),
  listPolicies: vi.fn(),
  setPolicy: vi.fn(),
}));
vi.mock('../src/services/project.service.js', () => ({ listProjects }));
const { addTaskParent, updateTask } = vi.hoisted(() => ({
  addTaskParent: vi.fn(async () => ({ already_linked: false })),
  updateTask: vi.fn(async (id: string) => ({ id })),
}));
vi.mock('../src/services/task.service.js', () => ({ getTaskByHumanId, addTaskParent, updateTask }));

import { resetMockDb, setRows, writes } from './helpers/table-mock-db.js';

function seed(projectIds: string[] | null) {
  setRows('api_keys', [
    {
      apiKey: {
        id: 'agent-key',
        user_id: AGENT,
        org_id: ORG,
        key_hash: `hash:${TOKEN}`,
        key_prefix: TOKEN.slice(0, 8),
        key_lookup: createHash('sha256').update(TOKEN).digest('hex'),
        scope: 'read_write',
        project_ids: projectIds,
        expires_at: null,
        rotated_at: null,
        rotation_grace_expires_at: null,
        minted_by: null,
      },
      user: {
        id: AGENT,
        org_id: ORG,
        email: 'agent@svc.example',
        display_name: 'Agent',
        avatar_url: null,
        timezone: 'UTC',
        is_active: true,
        is_superuser: false,
        kind: 'service',
      },
    },
  ]);
  setRows('organization_memberships', [{ org_id: ORG, is_default: true, joined_at: new Date(0) }]);
  setRows('account_group_memberships', [{ scope_id: ORG, legacy_role: 'member' }]);
  setRows('projects', [{ org_id: ORG }]);
  setRows('project_memberships', [{ user_id: AGENT, role: 'member' }]);
}

async function buildApp(): Promise<FastifyInstance> {
  const { default: authPlugin } = await import('../src/plugins/auth.js');
  const { default: agentPolicyRoutes } = await import('../src/routes/agent-policies.routes.js');
  const { default: agentRoutes } = await import('../src/routes/agent.routes.js');
  const { default: projectRoutes } = await import('../src/routes/project.routes.js');
  const { default: taskRoutes } = await import('../src/routes/task.routes.js');
  const app = Fastify({ logger: false });
  app.decorate('requireCan', () => async () => undefined);
  app.decorate('redis', { get: vi.fn(async () => null), set: vi.fn(async () => 'OK'), del: vi.fn() } as never);
  await app.register(cookie);
  await app.register(authPlugin);
  await app.register(agentPolicyRoutes);
  await app.register(agentRoutes);
  await app.register(projectRoutes);
  await app.register(taskRoutes);
  await app.ready();
  return app;
}

async function call(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) {
  const app = await buildApp();
  const res = await app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${TOKEN}` },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
  await app.close();
  return res;
}

beforeEach(() => {
  resetMockDb();
  checkPolicy.mockClear();
});

describe('service account key restricted to one project', () => {
  it('gets an answer from the MCP policy check for its own account', async () => {
    seed([PROJECT_P]);
    const res = await call('POST', `/v1/agent-policies/${AGENT}/check?tool=create_task`, {});
    expect(res.statusCode).toBe(200);
    expect(res.json().data.allowed).toBe(true);
    expect(checkPolicy).toHaveBeenCalledWith(AGENT, 'create_task');
  });

  it('cannot read the policy decision of another account', async () => {
    seed([PROJECT_P]);
    const res = await call('POST', `/v1/agent-policies/${OTHER_AGENT}/check?tool=create_task`, {});
    expect(res.statusCode).toBe(403);
    expect(checkPolicy).not.toHaveBeenCalled();
  });

  it('can send a heartbeat', async () => {
    seed([PROJECT_P]);
    const res = await call('POST', '/v1/agents/heartbeat', { runner_name: 'runner-1' });
    expect(res.statusCode).toBe(200);
  });

  it('can self-report into its own project only', async () => {
    seed([PROJECT_P]);
    const ok = await call('POST', '/v1/agents/self-report', { summary: 'done', project_id: PROJECT_P });
    expect(ok.statusCode).toBe(201);
    const refused = await call('POST', '/v1/agents/self-report', { summary: 'done', project_id: PROJECT_Q });
    expect(refused.statusCode).toBe(403);
    expect(writes('insert', 'activity_log')).toHaveLength(1);
  });

  it('lists only its own projects', async () => {
    seed([PROJECT_P]);
    const res = await call('GET', '/projects');
    expect(res.statusCode).toBe(200);
    expect(res.json().data.map((p: { id: string }) => p.id)).toEqual([PROJECT_P]);
  });

  it('resolves a task reference in its own project only', async () => {
    seed([PROJECT_P]);
    const ok = await call('GET', '/tasks/by-ref/RES-1');
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.id).toBe('task-in-p');
    const other = await call('GET', '/tasks/by-ref/LUAU-1');
    expect(other.statusCode).toBe(404);
  });
});

describe('parent task links and project restriction', () => {
  const CHILD_IN_P = '44444444-4444-4444-8444-444444444444';
  const PARENT_IN_P = '55555555-5555-4555-8555-555555555555';
  const PARENT_IN_Q = '66666666-6666-4666-8666-666666666666';

  function seedTasks() {
    // Each task row answers with its own project, picked by the id queried.
    setRows('tasks', (c) => {
      if (c.params.includes(PARENT_IN_Q)) return [{ project_id: PROJECT_Q }];
      if (c.params.includes(PARENT_IN_P) || c.params.includes(CHILD_IN_P)) return [{ project_id: PROJECT_P }];
      return [];
    });
  }

  beforeEach(() => {
    addTaskParent.mockClear();
    updateTask.mockClear();
  });

  it('refuses a parent in a project outside the key restriction', async () => {
    seed([PROJECT_P]);
    seedTasks();
    const res = await call('POST', `/tasks/${CHILD_IN_P}/parents`, { parent_task_id: PARENT_IN_Q });
    expect(res.statusCode).toBe(404);
    expect(addTaskParent).not.toHaveBeenCalled();
    const patch = await call('PATCH', `/tasks/${CHILD_IN_P}`, { parent_task_id: PARENT_IN_Q });
    expect(patch.statusCode).toBe(404);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('links a parent in the same allowed project', async () => {
    seed([PROJECT_P]);
    seedTasks();
    const res = await call('POST', `/tasks/${CHILD_IN_P}/parents`, { parent_task_id: PARENT_IN_P });
    expect(res.statusCode).toBe(200);
    expect(addTaskParent).toHaveBeenCalledTimes(1);
  });
});

describe('unrestricted service account key', () => {
  it('still lists every project and may check any policy', async () => {
    seed(null);
    const projects = await call('GET', '/projects');
    expect(projects.json().data).toHaveLength(2);
    const check = await call('POST', `/v1/agent-policies/${OTHER_AGENT}/check?tool=create_task`, {});
    expect(check.statusCode).toBe(200);
  });
});
