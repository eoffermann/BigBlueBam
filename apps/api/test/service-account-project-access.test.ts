// Service accounts follow the same project access rule as people: project
// routes act for a service account only in projects where it holds a
// project membership. Operators add the internal MCP account (which runs
// Bolt automation actions) to projects with
// `cli add-service-account-to-projects`, backed by
// addServiceAccountToProjects().
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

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
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn(async () => undefined) }));
vi.mock('../src/services/bolt-event-enricher.service.js', () => ({
  enrichTask: vi.fn(async () => ({})),
  loadActor: vi.fn(async () => null),
  loadOrg: vi.fn(async () => null),
  loadPhase: vi.fn(async () => null),
}));

import { calls, mockDb, resetMockDb, setRows, writesTo } from './helpers/route-table-mock-db.js';
import {
  addServiceAccountToProjects,
  ServiceAccountProjectsError,
} from '../src/services/service-account-projects.js';

const ORG = '3a000000-0000-4000-8000-000000000001';
const OTHER_ORG = '3a000000-0000-4000-8000-000000000002';
const SVC = '3b000000-0000-4000-8000-000000000001';
const HUMAN = '3b000000-0000-4000-8000-000000000002';
const P1 = '3c000000-0000-4000-8000-000000000001';
const P2 = '3c000000-0000-4000-8000-000000000002';
const FOREIGN_P = '3c000000-0000-4000-8000-000000000003';
const PHASE = '3d000000-0000-4000-8000-000000000001';

beforeEach(() => {
  resetMockDb();
});

describe('project routes and service accounts', () => {
  async function createTaskAs(memberships: unknown[]) {
    setRows('projects', [{ id: P1, org_id: ORG, task_id_prefix: 'OPS', task_id_sequence: 1 }]);
    setRows('project_memberships', memberships);
    setRows('phases', [{ id: PHASE, project_id: P1, name: 'To do', position: 0 }]);
    const app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => undefined);
    app.decorateRequest('user', null);
    app.addHook('onRequest', async (req) => {
      (req as unknown as { user: unknown }).user = {
        id: SVC,
        org_id: ORG,
        active_org_id: ORG,
        role: 'member',
        kind: 'service',
        is_superuser: false,
        api_key_scope: 'read_write',
      };
    });
    await app.register((await import('../src/routes/task.routes.js')).default);
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: `/projects/${P1}/tasks`,
      payload: { title: 'Follow up on SLA breach', phase_id: PHASE },
    });
    await app.close();
    return res;
  }

  it('a service account without a project membership cannot create tasks there', async () => {
    const res = await createTaskAs([]);
    expect(res.statusCode).toBe(404);
    expect(writesTo('tasks')).toHaveLength(0);
  });

  it('a service account that belongs to the project can create tasks there', async () => {
    const res = await createTaskAs([{ user_id: SVC, project_id: P1, role: 'member' }]);
    expect(res.statusCode, res.body).toBe(201);
    expect(calls.some((c) => c.op === 'insert' && c.table === 'tasks')).toBe(true);
  });
});

describe('addServiceAccountToProjects', () => {
  function seed() {
    setRows('users', [{ id: SVC, org_id: ORG, kind: 'service' }]);
    setRows('projects', [
      { id: P1, org_id: ORG },
      { id: P2, org_id: ORG },
      { id: FOREIGN_P, org_id: OTHER_ORG },
    ]);
    setRows('project_memberships', [{ project_id: P2, user_id: SVC, role: 'member' }]);
    setRows('organization_memberships', [{ user_id: SVC, org_id: ORG }]);
  }

  it('adds the account as a member of every project in its org it is not already in', async () => {
    seed();
    const result = await addServiceAccountToProjects(mockDb, { userId: SVC });
    expect(result).toEqual({ orgId: ORG, added: [P1], alreadyMember: [P2], outsideOrg: [] });
    const insert = writesTo('project_memberships');
    expect(insert).toHaveLength(1);
    expect(insert[0]?.values).toEqual([{ project_id: P1, user_id: SVC, role: 'member' }]);
  });

  it('never joins a project in another org', async () => {
    seed();
    const result = await addServiceAccountToProjects(mockDb, { userId: SVC, projectIds: [P1, FOREIGN_P] });
    expect(result.added).toEqual([P1]);
    expect(result.outsideOrg).toEqual([FOREIGN_P]);
    const values = writesTo('project_memberships').flatMap((c) => c.values as Array<{ project_id: string }>);
    expect(values.map((v) => v.project_id)).not.toContain(FOREIGN_P);
  });

  it('writes nothing when the account already belongs to every project', async () => {
    seed();
    setRows('project_memberships', [
      { project_id: P1, user_id: SVC },
      { project_id: P2, user_id: SVC },
    ]);
    const result = await addServiceAccountToProjects(mockDb, { userId: SVC });
    expect(result.added).toEqual([]);
    expect(writesTo('project_memberships')).toHaveLength(0);
  });

  it('refuses a service account that was removed from its org', async () => {
    seed();
    setRows('organization_memberships', []);
    await expect(addServiceAccountToProjects(mockDb, { userId: SVC })).rejects.toThrow(
      'Service account is no longer a member of its organization',
    );
    expect(writesTo('project_memberships')).toHaveLength(0);
  });

  it('only adds service accounts, never people', async () => {
    setRows('users', [{ id: HUMAN, org_id: ORG, kind: 'human' }]);
    await expect(addServiceAccountToProjects(mockDb, { userId: HUMAN })).rejects.toBeInstanceOf(
      ServiceAccountProjectsError,
    );
    expect(writesTo('project_memberships')).toHaveLength(0);
  });
});
