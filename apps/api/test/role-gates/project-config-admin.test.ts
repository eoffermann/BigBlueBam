import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// Project configuration is for project admins: creating, changing,
// reordering and deleting phases; creating, changing, starting, completing
// and cancelling sprints; deleting labels, epics, custom fields and task
// templates; and imports, which create phases, labels and sprints. Project
// members keep task work and may still create labels.
// (docs/reference/permissions.md, section 3.)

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
vi.mock('../../src/services/slack-notify.service.js', () => ({ postToSlack: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn(async () => undefined) }));
vi.mock('../../src/services/bolt-event-enricher.service.js', () => ({
  loadActor: vi.fn(async () => null),
  loadOrg: vi.fn(async () => null),
  loadProjectContext: vi.fn(async () => null),
  epicUrl: vi.fn(() => ''),
}));
vi.mock('../../src/services/activity.service.js', () => ({ logActivity: vi.fn(async () => undefined) }));
const imports = vi.hoisted(() => ({
  runImport: vi.fn(async () => ({ created: 0 })),
  previewImport: vi.fn(async () => ({ rows: [] })),
}));
vi.mock('../../src/services/import.service.js', () => ({
  findOrCreatePhase: vi.fn(),
  findOrCreateLabel: vi.fn(),
  findAssignableUserByEmail: vi.fn(),
  getDefaultPhase: vi.fn(),
  normalizePriority: vi.fn((v: string) => v),
  runImport: imports.runImport,
  previewImport: imports.previewImport,
  ImportError: class ImportError extends Error {},
}));

import { resetMockDb, setRows, calls } from '../helpers/table-mock-db.js';
import phaseRoutes from '../../src/routes/phase.routes.js';
import sprintRoutes from '../../src/routes/sprint.routes.js';
import labelRoutes from '../../src/routes/label.routes.js';
import epicRoutes from '../../src/routes/epic.routes.js';
import customFieldRoutes from '../../src/routes/custom-field.routes.js';
import templateRoutes from '../../src/routes/template.routes.js';
import importRoutes from '../../src/routes/import.routes.js';

const ORG = '2a2a2a2a-2a2a-4a2a-8a2a-2a2a2a2a2a2a';
const PROJECT = '2c2c2c2c-2c2c-4c2c-8c2c-2c2c2c2c2c2c';
const ENTITY = '2e2e2e2e-2e2e-4e2e-8e2e-2e2e2e2e2e2e';
const CALLER = '2f2f2f2f-2f2f-4f2f-8f2f-2f2f2f2f2f2f';

let app: FastifyInstance;
let caller: { role: string; projectRole: string };

beforeEach(async () => {
  resetMockDb();
  vi.clearAllMocks();
  caller = { role: 'member', projectRole: 'member' };
  const owned = [{ id: ENTITY, project_id: PROJECT }];
  for (const t of ['phases', 'sprints', 'labels', 'epics', 'custom_field_definitions', 'task_templates']) {
    setRows(t, owned);
  }
  setRows('projects', [{ id: PROJECT, org_id: ORG }]);
  setRows('project_memberships', () => [{ user_id: CALLER, role: caller.projectRole }]);
  setRows('tasks', []);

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
  for (const r of [phaseRoutes, sprintRoutes, labelRoutes, epicRoutes, customFieldRoutes, templateRoutes, importRoutes]) {
    await app.register(r);
  }
  await app.ready();
});
afterEach(async () => {
  await app.close();
});

function writesMade() {
  return calls.filter((c) => c.op === 'insert' || c.op === 'update' || c.op === 'delete' || c.op === 'execute');
}

const CONFIG_ROUTES: Array<[string, string]> = [
  ['POST', `/projects/${PROJECT}/phases`],
  ['PATCH', `/phases/${ENTITY}`],
  ['DELETE', `/phases/${ENTITY}`],
  ['POST', `/projects/${PROJECT}/phases/reorder`],
  ['POST', `/projects/${PROJECT}/sprints`],
  ['PATCH', `/sprints/${ENTITY}`],
  ['POST', `/sprints/${ENTITY}/start`],
  ['POST', `/sprints/${ENTITY}/complete`],
  ['POST', `/sprints/${ENTITY}/cancel`],
  ['DELETE', `/labels/${ENTITY}`],
  ['DELETE', `/epics/${ENTITY}`],
  ['DELETE', `/custom-fields/${ENTITY}`],
  ['DELETE', `/task-templates/${ENTITY}`],
  ['POST', `/projects/${PROJECT}/import/csv`],
  ['POST', `/projects/${PROJECT}/import/csv/preview`],
  ['POST', `/projects/${PROJECT}/import/trello`],
  ['POST', `/projects/${PROJECT}/import/jira`],
  ['POST', `/projects/${PROJECT}/import/github`],
];

describe('project configuration needs the project admin role', () => {
  it.each(CONFIG_ROUTES)('a project member gets 403 on %s %s and nothing is written', async (method, url) => {
    const res = await app.inject({ method: method as 'POST', url, payload: {} });
    expect(res.statusCode).toBe(403);
    expect(writesMade()).toEqual([]);
    expect(imports.runImport).not.toHaveBeenCalled();
  });

  it.each([
    ['viewer', 'admin'],
    ['guest', 'admin'],
    ['member', 'viewer'],
  ])('org %s with project role %s cannot complete a sprint', async (role, projectRole) => {
    caller = { role, projectRole };
    const res = await app.inject({ method: 'POST', url: `/sprints/${ENTITY}/complete`, payload: {} });
    expect(res.statusCode).toBe(403);
    expect(writesMade()).toEqual([]);
  });

  it('someone outside the project gets 404', async () => {
    setRows('project_memberships', []);
    const res = await app.inject({ method: 'DELETE', url: `/phases/${ENTITY}` });
    expect(res.statusCode).toBe(404);
  });
});

describe('project admins manage the configuration', () => {
  beforeEach(() => {
    caller = { role: 'member', projectRole: 'admin' };
  });

  it('a project admin deletes a phase', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/phases/${ENTITY}` });
    expect(res.statusCode).toBe(200);
    expect(calls.some((c) => c.op === 'delete' && c.table === 'phases')).toBe(true);
  });

  it('a project admin creates a sprint', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/projects/${PROJECT}/sprints`,
      payload: { name: 'Sprint 1', start_date: '2026-01-05', end_date: '2026-01-19' },
    });
    expect(res.statusCode).toBe(201);
    expect(calls.some((c) => c.op === 'insert' && c.table === 'sprints')).toBe(true);
  });

  it('a project admin reaches the sprint completion step', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/sprints/${ENTITY}/complete`,
      payload: { carry_forward: { target_sprint_id: ENTITY, tasks: [] } },
    });
    // The guard passed and the handler locked the sprint row (the mock
    // returns no row, so the handler answers that the sprint is missing).
    expect(res.statusCode).not.toBe(403);
    expect(calls.some((c) => c.op === 'execute')).toBe(true);
  });

  it.each([
    ['labels', `/labels/${ENTITY}`],
    ['epics', `/epics/${ENTITY}`],
    ['custom_field_definitions', `/custom-fields/${ENTITY}`],
    ['task_templates', `/task-templates/${ENTITY}`],
  ])('a project admin deletes from %s', async (table, url) => {
    const res = await app.inject({ method: 'DELETE', url });
    expect(res.statusCode).toBe(200);
    expect(calls.some((c) => c.op === 'delete' && c.table === table)).toBe(true);
  });

  it('a project admin runs a CSV import', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/projects/${PROJECT}/import/csv`,
      payload: { rows: [{ title: 'Imported task' }], mapping: { title: 'title' } },
    });
    expect(res.statusCode).not.toBe(403);
  });
});

describe('project members keep content work', () => {
  it('a project member creates a label', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/projects/${PROJECT}/labels`,
      payload: { name: 'bug' },
    });
    expect(res.statusCode).toBe(201);
    expect(calls.some((c) => c.op === 'insert' && c.table === 'labels')).toBe(true);
  });

  it('a project member reads the sprints', async () => {
    const res = await app.inject({ method: 'GET', url: `/projects/${PROJECT}/sprints` });
    expect(res.statusCode).toBe(200);
  });
});
