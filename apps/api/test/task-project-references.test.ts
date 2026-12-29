// A task points only at rows of its own project: its phase, task state,
// sprint, epic and labels carry the task's project_id, and its assignee is a
// member of the project's org. Every write path (create, PATCH, move, bulk,
// upsert by external id, task templates, imports) answers 400
// VALIDATION_ERROR for a value from another project and writes nothing.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/route-table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/route-table-mock-db.js');
  return { env: m.testEnv };
});
vi.mock('../src/services/realtime.service.js', () => ({
  broadcastToProject: vi.fn(),
  broadcastToUser: vi.fn(),
}));
vi.mock('../src/lib/bolt-events.js',() => ({ publishBoltEvent: vi.fn(async () => undefined) }));
vi.mock('../src/services/bolt-event-enricher.service.js', () => ({
  enrichTask: vi.fn(async () => ({})),
  loadActor: vi.fn(async () => null),
  loadOrg: vi.fn(async () => null),
  loadPhase: vi.fn(async () => null),
}));
vi.mock('../src/services/notification-fanout.service.js', () => ({
  fanoutNotification: vi.fn(async () => undefined),
  enqueueNotification: vi.fn(async () => undefined),
}));
vi.mock('../src/services/feed-queue.js', () => ({
  enqueueFeedFanin: vi.fn(async () => undefined),
  feedFaninForTask: vi.fn(async () => undefined),
}));
vi.mock('../src/services/task-links-queue.service.js', () => ({
  enqueueTaskLinkTitleFetch: vi.fn(async () => undefined),
}));

import { calls, mockDb, resetMockDb, setRows, writesTo } from './helpers/route-table-mock-db.js';

const ORG = '1a000000-0000-4000-8000-000000000001';
const OTHER_ORG = '1a000000-0000-4000-8000-000000000002';
const PROJECT = '1b000000-0000-4000-8000-000000000001';
const OTHER_PROJECT = '1b000000-0000-4000-8000-000000000002';
const CALLER = '1c000000-0000-4000-8000-000000000001';
const ORG_PEER = '1c000000-0000-4000-8000-000000000002'; // org member, not a project member
const OUTSIDER = '1c000000-0000-4000-8000-000000000003'; // member of another org only
const TASK = '1d000000-0000-4000-8000-000000000001';
const TEMPLATE = '1e000000-0000-4000-8000-000000000001';

const PHASE = '2a000000-0000-4000-8000-000000000001';
const PHASE_2 = '2a000000-0000-4000-8000-000000000003';
const FOREIGN_PHASE = '2a000000-0000-4000-8000-000000000002';
const STATE = '2b000000-0000-4000-8000-000000000001';
const FOREIGN_STATE = '2b000000-0000-4000-8000-000000000002';
const SPRINT = '2c000000-0000-4000-8000-000000000001';
const FOREIGN_SPRINT = '2c000000-0000-4000-8000-000000000002';
const EPIC = '2d000000-0000-4000-8000-000000000001';
const FOREIGN_EPIC = '2d000000-0000-4000-8000-000000000002';
const LABEL = '2e000000-0000-4000-8000-000000000001';
const FOREIGN_LABEL = '2e000000-0000-4000-8000-000000000002';

const caller = {
  id: CALLER,
  org_id: ORG,
  active_org_id: ORG,
  role: 'member',
  is_superuser: false,
  api_key_scope: null,
  display_name: 'Caller',
};

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorate('requireCan', () => async () => undefined);
  app.decorate('redis', {
    get: vi.fn(async () => null),
    set: vi.fn(async () => 'OK'),
    del: vi.fn(async () => 0),
    publish: vi.fn(async () => 0),
  });
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req) => {
    (req as unknown as { user: typeof caller }).user = caller;
  });
  for (const path of [
    '../src/routes/task.routes.js',
    '../src/routes/template.routes.js',
    '../src/routes/sprint.routes.js',
    '../src/routes/phase.routes.js',
  ]) {
    const mod = await import(path);
    await app.register(mod.default);
  }
  await app.ready();
  return app;
}

function seed() {
  setRows('projects', [
    { id: PROJECT, org_id: ORG, name: 'Mobile', task_id_prefix: 'MOB', task_id_sequence: 7 },
  ]);
  setRows('project_memberships', [{ id: 'pm-1', user_id: CALLER, project_id: PROJECT, role: 'member' }]);
  setRows('organization_memberships', [
    { user_id: CALLER, org_id: ORG },
    { user_id: ORG_PEER, org_id: ORG },
    { user_id: OUTSIDER, org_id: OTHER_ORG },
  ]);
  setRows('phases', [
    { id: PHASE, project_id: PROJECT, name: 'To do', position: 0, is_start: true, is_terminal: false },
    { id: PHASE_2, project_id: PROJECT, name: 'Doing', position: 1, is_start: false, is_terminal: false },
    { id: FOREIGN_PHASE, project_id: OTHER_PROJECT, name: 'Elsewhere', position: 0 },
  ]);
  setRows('task_states', [
    { id: STATE, project_id: PROJECT },
    { id: FOREIGN_STATE, project_id: OTHER_PROJECT },
  ]);
  setRows('sprints', [
    { id: SPRINT, project_id: PROJECT },
    { id: FOREIGN_SPRINT, project_id: OTHER_PROJECT },
  ]);
  setRows('epics', [
    { id: EPIC, project_id: PROJECT },
    { id: FOREIGN_EPIC, project_id: OTHER_PROJECT },
  ]);
  setRows('labels', [
    { id: LABEL, project_id: PROJECT },
    { id: FOREIGN_LABEL, project_id: OTHER_PROJECT },
  ]);
  setRows('tasks', [
    {
      id: TASK,
      project_id: PROJECT,
      human_id: 'MOB-1',
      title: 'Existing',
      phase_id: PHASE,
      state_id: null,
      sprint_id: null,
      epic_id: null,
      assignee_id: OUTSIDER, // stored before the rule; resending it is allowed
      labels: [FOREIGN_LABEL],
      position: 1024,
    },
  ]);
  setRows('task_templates', [
    {
      id: TEMPLATE,
      project_id: PROJECT,
      name: 'Bug',
      phase_id: PHASE,
      label_ids: [LABEL],
      subtask_titles: [],
      priority: 'medium',
    },
  ]);
}

function taskWrites() {
  return writesTo('tasks');
}

beforeEach(() => {
  resetMockDb();
  seed();
});

const FOREIGN_FIELDS: Array<[field: string, body: Record<string, unknown>]> = [
  ['phase_id', { phase_id: FOREIGN_PHASE }],
  ['state_id', { state_id: FOREIGN_STATE }],
  ['sprint_id', { sprint_id: FOREIGN_SPRINT }],
  ['epic_id', { epic_id: FOREIGN_EPIC }],
  ['label_ids', { label_ids: [LABEL, FOREIGN_LABEL] }],
  ['assignee_id', { assignee_id: OUTSIDER }],
];

describe('POST /projects/:id/tasks', () => {
  for (const [field, extra] of FOREIGN_FIELDS) {
    it(`refuses ${field} from outside the project with 400 and creates nothing`, async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: `/projects/${PROJECT}/tasks`,
        payload: { title: 'New', phase_id: PHASE, ...extra },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      expect(res.json().error.details.map((d: { field: string }) => d.field)).toEqual([field]);
      expect(taskWrites()).toHaveLength(0);
      expect(writesTo('projects')).toHaveLength(0);
      await app.close();
    });
  }

  it('creates a task whose references all belong to the project', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/projects/${PROJECT}/tasks`,
      payload: {
        title: 'New',
        phase_id: PHASE,
        state_id: STATE,
        sprint_id: SPRINT,
        epic_id: EPIC,
        label_ids: [LABEL],
        assignee_id: ORG_PEER,
        story_points: 3,
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const insert = calls.find((c) => c.op === 'insert' && c.table === 'tasks');
    expect(insert?.values).toMatchObject({ project_id: PROJECT, sprint_id: SPRINT, assignee_id: ORG_PEER });
    await app.close();
  });
});

describe('PATCH /tasks/:id', () => {
  for (const [field, extra] of FOREIGN_FIELDS.filter(([f]) => f !== 'assignee_id' && f !== 'label_ids')) {
    it(`refuses ${field} from outside the project with 400 and updates nothing`, async () => {
      const app = await buildApp();
      const res = await app.inject({ method: 'PATCH', url: `/tasks/${TASK}`, payload: extra });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.details[0].field).toBe(field);
      expect(taskWrites()).toHaveLength(0);
      await app.close();
    });
  }

  it('refuses a newly added label from another project', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'PATCH',
      url: `/tasks/${TASK}`,
      payload: { label_ids: [FOREIGN_LABEL, '2e000000-0000-4000-8000-000000000009'] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details[0].field).toBe('label_ids');
    expect(taskWrites()).toHaveLength(0);
    await app.close();
  });

  it('refuses a new assignee from another org', async () => {
    resetMockDb();
    seed();
    setRows('tasks', [{ id: TASK, project_id: PROJECT, phase_id: PHASE, assignee_id: null, labels: [] }]);
    const app = await buildApp();
    const res = await app.inject({ method: 'PATCH', url: `/tasks/${TASK}`, payload: { assignee_id: OUTSIDER } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details[0].field).toBe('assignee_id');
    expect(taskWrites()).toHaveLength(0);
    await app.close();
  });

  it('accepts an edit that resends the stored assignee and labels unchanged', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'PATCH',
      url: `/tasks/${TASK}`,
      payload: { title: 'Renamed', assignee_id: OUTSIDER, label_ids: [FOREIGN_LABEL], sprint_id: SPRINT },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(taskWrites().some((c) => c.op === 'update')).toBe(true);
    await app.close();
  });
});

describe('POST /tasks/:id/move', () => {
  it('refuses a target phase from another project', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/tasks/${TASK}/move`,
      payload: { phase_id: FOREIGN_PHASE, position: 1 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details[0].field).toBe('phase_id');
    expect(taskWrites()).toHaveLength(0);
    await app.close();
  });

  it('refuses a target sprint from another project', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/tasks/${TASK}/move`,
      payload: { phase_id: PHASE_2, position: 1, sprint_id: FOREIGN_SPRINT },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details[0].field).toBe('sprint_id');
    expect(taskWrites()).toHaveLength(0);
    await app.close();
  });
});

describe('POST /tasks/bulk', () => {
  it('reports a per-task failure for a sprint from another project and updates nothing', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/tasks/bulk',
      payload: { task_ids: [TASK], operation: 'update', fields: { sprint_id: FOREIGN_SPRINT } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual([expect.objectContaining({ task_id: TASK, success: false })]);
    expect(taskWrites()).toHaveLength(0);
    await app.close();
  });
});

describe('POST /v1/tasks/upsert-by-external-id', () => {
  it('refuses a sprint from another project on insert', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/tasks/upsert-by-external-id',
      payload: { project_id: PROJECT, external_id: 'ext-9', title: 'Intake', sprint_id: FOREIGN_SPRINT },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details[0].field).toBe('sprint_id');
    expect(taskWrites()).toHaveLength(0);
    await app.close();
  });

  it('refuses a sprint from another project on update', async () => {
    setRows('tasks', [
      { id: TASK, project_id: PROJECT, external_id: 'ext-1', phase_id: PHASE, sprint_id: null, labels: [] },
    ]);
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/tasks/upsert-by-external-id',
      payload: { project_id: PROJECT, external_id: 'ext-1', title: 'Intake', sprint_id: FOREIGN_SPRINT },
    });
    expect(res.statusCode).toBe(400);
    expect(taskWrites()).toHaveLength(0);
    await app.close();
  });
});

describe('task templates', () => {
  it('refuses a template whose phase belongs to another project', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/projects/${PROJECT}/task-templates`,
      payload: { name: 'Bug', phase_id: FOREIGN_PHASE },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details[0].field).toBe('phase_id');
    expect(writesTo('task_templates')).toHaveLength(0);
    await app.close();
  });

  it('refuses to apply a template with a sprint from another project', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/projects/${PROJECT}/task-templates/${TEMPLATE}/apply`,
      payload: { sprint_id: FOREIGN_SPRINT },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details[0].field).toBe('sprint_id');
    expect(taskWrites()).toHaveLength(0);
    await app.close();
  });

  it('refuses to apply a template with an assignee from another org', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/projects/${PROJECT}/task-templates/${TEMPLATE}/apply`,
      payload: { assignee_id: OUTSIDER },
    });
    expect(res.statusCode).toBe(400);
    expect(taskWrites()).toHaveLength(0);
    await app.close();
  });
});

/** Completing sprints and deleting phases are project admin actions. */
function callerIsProjectAdmin() {
  setRows('project_memberships', [{ id: 'pm-1', user_id: CALLER, project_id: PROJECT, role: 'admin' }]);
}

describe('POST /sprints/:id/complete', () => {
  beforeEach(callerIsProjectAdmin);
  // The sprint row is read with a raw SELECT ... FOR UPDATE.
  function activeSprint() {
    vi.spyOn(mockDb, 'execute').mockResolvedValueOnce([
      { id: SPRINT, project_id: PROJECT, name: 'Sprint 4', status: 'active' },
    ]);
  }

  it('refuses to carry forward a task from another project and changes nothing', async () => {
    setRows('tasks', [
      { id: TASK, project_id: PROJECT },
      { id: '1d000000-0000-4000-8000-000000000009', project_id: OTHER_PROJECT },
    ]);
    activeSprint();
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/sprints/${SPRINT}/complete`,
      payload: {
        carry_forward: {
          target_sprint_id: SPRINT,
          tasks: [{ task_id: '1d000000-0000-4000-8000-000000000009', action: 'backlog' }],
        },
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details[0].field).toBe('carry_forward.tasks');
    expect(taskWrites()).toHaveLength(0);
    expect(writesTo('sprints')).toHaveLength(0);
    expect(writesTo('sprint_tasks')).toHaveLength(0);
    await app.close();
  });

  it('refuses a carry-forward target sprint from another project', async () => {
    setRows('tasks', [{ id: TASK, project_id: PROJECT }]);
    activeSprint();
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/sprints/${SPRINT}/complete`,
      payload: {
        carry_forward: { target_sprint_id: FOREIGN_SPRINT, tasks: [{ task_id: TASK, action: 'carry_forward' }] },
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details[0].field).toBe('carry_forward.target_sprint_id');
    expect(taskWrites()).toHaveLength(0);
    expect(writesTo('sprints')).toHaveLength(0);
    await app.close();
  });

  it('completes a sprint whose carry-forward stays inside the project', async () => {
    setRows('tasks', [{ id: TASK, project_id: PROJECT }]);
    setRows('sprints', [
      { id: SPRINT, project_id: PROJECT },
      { id: '2c000000-0000-4000-8000-000000000005', project_id: PROJECT },
    ]);
    activeSprint();
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/sprints/${SPRINT}/complete`,
      payload: {
        carry_forward: {
          target_sprint_id: '2c000000-0000-4000-8000-000000000005',
          tasks: [{ task_id: TASK, action: 'carry_forward' }],
        },
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(taskWrites().some((c) => c.op === 'update')).toBe(true);
    await app.close();
  });
});

describe('DELETE /phases/:id?migrate_to=', () => {
  beforeEach(callerIsProjectAdmin);
  it('refuses to move the tasks into a phase of another project and deletes nothing', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'DELETE', url: `/phases/${PHASE}?migrate_to=${FOREIGN_PHASE}` });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details[0].field).toBe('migrate_to');
    expect(taskWrites()).toHaveLength(0);
    expect(writesTo('phases')).toHaveLength(0);
    await app.close();
  });

  it('moves the tasks into another phase of the same project', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'DELETE', url: `/phases/${PHASE}?migrate_to=${PHASE_2}` });
    expect(res.statusCode, res.body).toBe(200);
    expect(taskWrites().some((c) => c.op === 'update')).toBe(true);
    await app.close();
  });
});

describe('import assignee resolution', () => {
  it('resolves only users who belong to the project org', async () => {
    const { findAssignableUserByEmail } = await import('../src/services/import.service.js');
    setRows('users', (call) => {
      if (call.whereText.includes('outsider@')) return [{ id: OUTSIDER, email: 'outsider@other.example' }];
      if (call.whereText.includes('peer@')) return [{ id: ORG_PEER, email: 'peer@mobile.example' }];
      return [];
    });
    expect(await findAssignableUserByEmail(PROJECT, 'outsider@other.example')).toBeNull();
    expect((await findAssignableUserByEmail(PROJECT, 'peer@mobile.example'))?.id).toBe(ORG_PEER);
  });
});
