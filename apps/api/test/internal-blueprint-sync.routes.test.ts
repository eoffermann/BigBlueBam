import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getTableName } from 'drizzle-orm';

// POST /internal/sync-from-blueprint applies a Blueprint node's label or
// description to its linked Bam task. It only lands on a task in a project
// of the diagram's org (org_id) that the editing user (user_id) could edit
// through PATCH /tasks/:id: a member of the project (or a SuperUser) who
// holds bam.task.update there.
//
// The db mock emulates the tables: a select keeps a row only when every
// bound value in its WHERE / join conditions appears among the row's values.

const SECRET = 's'.repeat(40);

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const PROJECT_A = '00000000-0000-4000-8000-0000000005a1';
const PROJECT_B = '00000000-0000-4000-8000-0000000005b1';
const TASK_A = '00000000-0000-4000-8000-0000000004a1';
const TASK_B = '00000000-0000-4000-8000-0000000004b1';
const MEMBER_B = '00000000-0000-4000-8000-0000000000b1';
const NON_MEMBER_B = '00000000-0000-4000-8000-0000000000b2';
const SUPERUSER = '00000000-0000-4000-8000-0000000000b3';
const VIEWER_B = '00000000-0000-4000-8000-0000000000b4';

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Array<Record<string, unknown>>>,
  orgGroups: {} as Record<string, string>,
  overrides: {} as Record<string, unknown[]>,
  updates: [] as unknown[],
  broadcastToProject: vi.fn(),
}));

const dialect = new PgDialect();
function params(cond: unknown): unknown[] {
  if (!cond) return [];
  try {
    return dialect.sqlToQuery(cond as never).params;
  } catch {
    return [];
  }
}

function selectChain() {
  const obj: Record<string, unknown> = {};
  let table = '';
  const conds: unknown[] = [];
  const rows = () => {
    const p = conds.flatMap(params);
    return (h.tables[table] ?? []).filter((r) => {
      const values = Object.values(r);
      return p.every((v) => values.includes(v));
    });
  };
  obj.from = (t: unknown) => {
    table = getTableName(t as never);
    return obj;
  };
  obj.innerJoin = (_t: unknown, c: unknown) => {
    conds.push(c);
    return obj;
  };
  obj.where = (c: unknown) => {
    conds.push(c);
    return obj;
  };
  obj.limit = () => obj;
  obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve(rows()).then(res, rej);
  return obj;
}

function updateChain() {
  const obj: Record<string, unknown> = {};
  obj.set = (v: unknown) => {
    h.updates.push(v);
    return obj;
  };
  obj.where = () => obj;
  obj.returning = async () => [{ id: 'task', project_id: 'project' }];
  return obj;
}

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', INTERNAL_SERVICE_SECRET: 's'.repeat(40) },
}));
vi.mock('../src/db/index.js', () => ({
  db: { select: () => selectChain(), update: () => updateChain() },
  connection: { end: vi.fn() },
}));
vi.mock('../src/services/realtime.service.js', () => ({ broadcastToProject: h.broadcastToProject }));

// Permission contexts as the api would load them: the built-in group each
// user holds in ORG_B, with that group's default for bam.task.update
// (Member: granted, Viewer: not). The real resolver decides from these.
const MEMBER_GROUP = '33333333-3333-4333-8333-333333333333';
const VIEWER_GROUP = '44444444-4444-4444-8444-444444444444';
vi.mock('../src/services/permissions.service.js', () => ({
  loadPermissionContextForUser: vi.fn(async (userId: string, scope: { org_id: string | null }) => {
    const user = h.tables.users?.find((u) => u.id === userId);
    if (!user) return null;
    const group = h.orgGroups[userId];
    return {
      subject: { id: userId, is_superuser: user.is_superuser === true, kind: 'human', api_key_scope: null },
      memberships: group
        ? [{ group_id: group, scope_type: 'org', scope_id: scope.org_id, detached_at: null }]
        : [],
      account_overrides: h.overrides[userId] ?? [],
      group_defaults: new Map([
        [`${MEMBER_GROUP}:bam.task.update`, true],
        [`${VIEWER_GROUP}:bam.task.update`, false],
      ]),
    };
  }),
}));

import internalBlueprintSyncRoutes from '../src/routes/internal-blueprint-sync.routes.js';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(internalBlueprintSyncRoutes);
  return app;
}

function sync(payload: Record<string, unknown>) {
  return {
    method: 'POST' as const,
    url: '/internal/sync-from-blueprint',
    headers: { 'x-internal-secret': SECRET },
    payload,
  };
}

beforeEach(() => {
  h.updates.length = 0;
  h.broadcastToProject.mockClear();
  // org_id on task rows stands in for the joined project's org.
  h.tables = {
    tasks: [
      { id: TASK_A, project_id: PROJECT_A, org_id: ORG_A, title: 'Org A task', description: null },
      { id: TASK_B, project_id: PROJECT_B, org_id: ORG_B, title: 'Org B task', description: null },
    ],
    users: [
      { id: MEMBER_B, is_superuser: false },
      { id: NON_MEMBER_B, is_superuser: false },
      { id: SUPERUSER, is_superuser: true },
    ],
    project_memberships: [
      { project_id: PROJECT_B, user_id: MEMBER_B },
      { project_id: PROJECT_B, user_id: VIEWER_B },
    ],
  };
  h.tables.users!.push({ id: VIEWER_B, is_superuser: false });
  h.orgGroups = { [MEMBER_B]: MEMBER_GROUP, [NON_MEMBER_B]: MEMBER_GROUP, [VIEWER_B]: VIEWER_GROUP };
  h.overrides = {};
});

describe('internal Blueprint to task sync', () => {
  it('refuses a payload without org_id and user_id', async () => {
    const app = await buildApp();
    const res = await app.inject(sync({ task_id: TASK_B, title: 'x' }));
    expect(res.statusCode).toBe(400);
    expect(h.updates).toHaveLength(0);
  });

  it("does not update a task in another org's project", async () => {
    const app = await buildApp();
    const res = await app.inject(sync({ task_id: TASK_A, org_id: ORG_B, user_id: MEMBER_B, title: 'x' }));
    expect(res.statusCode).toBe(404);
    expect(h.updates).toHaveLength(0);
  });

  it('does not update a task for a user outside its project', async () => {
    const app = await buildApp();
    const res = await app.inject(
      sync({ task_id: TASK_B, org_id: ORG_B, user_id: NON_MEMBER_B, title: 'x' }),
    );
    expect(res.statusCode).toBe(404);
    expect(h.updates).toHaveLength(0);
  });

  it('updates the task for a member of its project', async () => {
    const app = await buildApp();
    const res = await app.inject(sync({ task_id: TASK_B, org_id: ORG_B, user_id: MEMBER_B, title: 'New title' }));
    expect(res.statusCode).toBe(200);
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]).toMatchObject({ title: 'New title' });
  });

  it('does not update a task for a project member who may not edit tasks (Viewer)', async () => {
    const app = await buildApp();
    const res = await app.inject(sync({ task_id: TASK_B, org_id: ORG_B, user_id: VIEWER_B, title: 'x' }));
    expect(res.statusCode).toBe(404);
    expect(h.updates).toHaveLength(0);
  });

  it('updates the task for a Viewer who was granted task edits', async () => {
    h.overrides[VIEWER_B] = [
      { scope_type: 'org', scope_id: ORG_B, permission_id: 'bam.task.update', granted: true, is_snapshot: false },
    ];
    const app = await buildApp();
    const res = await app.inject(sync({ task_id: TASK_B, org_id: ORG_B, user_id: VIEWER_B, title: 'New title' }));
    expect(res.statusCode).toBe(200);
    expect(h.updates).toHaveLength(1);
  });

  it('updates the task for a SuperUser', async () => {
    const app = await buildApp();
    const res = await app.inject(sync({ task_id: TASK_B, org_id: ORG_B, user_id: SUPERUSER, title: 'New title' }));
    expect(res.statusCode).toBe(200);
    expect(h.updates).toHaveLength(1);
  });
});
