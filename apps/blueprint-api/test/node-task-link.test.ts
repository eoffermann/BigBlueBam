// A Blueprint node links to a Bam task only when the task is in a project
// of the diagram's org that the user can work in (a project member, or a
// SuperUser) and the user holds bam.task.update there, as PATCH /tasks/:id
// requires. The two-way title/description sync carries the org (and, from
// Blueprint, the user) so each side only touches its own org's rows.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import { resetState, state, type Row } from './_db-emulator.js';

vi.mock('../src/db/index.js', async () => ({
  db: (await import('./_db-emulator.js')).mockDb,
  connection: { end: vi.fn() },
}));
vi.mock('../src/env.js', async () => ({ env: (await import('./_db-emulator.js')).testEnv }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: { headers: Record<string, string>; user?: unknown }) => {
    request.user = JSON.parse(request.headers['x-test-user']!);
  },
  requireScope: () => async () => undefined,
}));
vi.mock('@bigbluebam/shared', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  publishBoltEvent: vi.fn(async () => {}),
}));
vi.mock('../src/lib/broadcast.js', () => ({ broadcastToDiagram: vi.fn(async () => {}) }));
vi.mock('../src/services/layout.service.js', () => ({
  applyLayout: vi.fn(async () => ({ algorithm: 'layered', positions: [] })),
}));

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const USER_B = '00000000-0000-4000-8000-0000000000b1';
const DIAGRAM_B = '00000000-0000-4000-8000-0000000004b1';
const DIAGRAM_A = '00000000-0000-4000-8000-0000000004a9';
const NODE_B = '00000000-0000-4000-8000-0000000004b2';
const NODE_A = '00000000-0000-4000-8000-0000000004a8';
const PROJECT_A = '00000000-0000-4000-8000-0000000005a1';
const PROJECT_B = '00000000-0000-4000-8000-0000000005b1';
const PROJECT_B_OTHER = '00000000-0000-4000-8000-0000000005b2';
const TASK_A = '00000000-0000-4000-8000-0000000004a1';
const TASK_B = '00000000-0000-4000-8000-0000000004b3';
const TASK_B_OTHER = '00000000-0000-4000-8000-0000000004b4';

function tables(): Record<string, Row[]> {
  return {
    blueprint_diagrams: [
      { id: DIAGRAM_B, org_id: ORG_B, created_by: USER_B, visibility: 'organization', project_id: null },
    ],
    // org_id on node rows stands in for the joined diagram's org.
    blueprint_nodes: [
      { id: NODE_B, diagram_id: DIAGRAM_B, org_id: ORG_B, label: 'n', description: null, ref_entity_type: 'bam.task', ref_entity_id: TASK_A },
      { id: NODE_A, diagram_id: DIAGRAM_A, org_id: ORG_A, label: 'a', description: null, ref_entity_type: 'bam.task', ref_entity_id: TASK_A },
    ],
    blueprint_edges: [],
    // org_id on task rows stands in for the joined project's org.
    tasks: [
      { id: TASK_A, project_id: PROJECT_A, org_id: ORG_A },
      { id: TASK_B, project_id: PROJECT_B, org_id: ORG_B },
      { id: TASK_B_OTHER, project_id: PROJECT_B_OTHER, org_id: ORG_B },
    ],
    projects: [
      { id: PROJECT_A, org_id: ORG_A },
      { id: PROJECT_B, org_id: ORG_B },
      { id: PROJECT_B_OTHER, org_id: ORG_B },
    ],
    project_memberships: [{ project_id: PROJECT_B, user_id: USER_B, role: 'member' }],
  };
}

function as(isSuperuser = false) {
  return {
    'x-test-user': JSON.stringify({
      id: USER_B,
      org_id: ORG_B,
      role: 'owner',
      is_superuser: isSuperuser,
      api_key_scope: null,
    }),
  };
}

async function buildApp() {
  const app = Fastify();
  app.decorate('redis', {} as never);
  const { default: nodeRoutes } = await import('../src/routes/nodes.routes.js');
  const { default: diagramRoutes } = await import('../src/routes/diagrams.routes.js');
  const { default: crossRoutes } = await import('../src/routes/cross-product.routes.js');
  await app.register(nodeRoutes);
  await app.register(diagramRoutes);
  await app.register(crossRoutes);
  await app.ready();
  return app;
}

// What the api's permission resolver answers for bam.task.update: 'allow'
// for a Member, 'deny' for a Viewer or Guest, 'down' when it cannot answer.
let taskUpdateDecision: 'allow' | 'deny' | 'down';
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  resetState(tables());
  state.writeResult = [
    { id: NODE_B, diagram_id: DIAGRAM_B, label: 'renamed', ref_entity_type: 'bam.task', ref_entity_id: TASK_A },
  ];
  taskUpdateDecision = 'allow';
  fetchMock = vi.fn(async (url: unknown) => {
    if (String(url).includes('/internal/permissions/dual-read')) {
      if (taskUpdateDecision === 'down') return new Response('{}', { status: 502 });
      return new Response(JSON.stringify({ data: { decision: taskUpdateDecision } }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
});

function dualReadBodies(): Array<Record<string, unknown>> {
  return fetchMock.mock.calls
    .filter((c) => String(c[0]).includes('/internal/permissions/dual-read'))
    .map((c) => JSON.parse(String((c[1] as RequestInit).body)) as Record<string, unknown>);
}
afterEach(() => {
  vi.unstubAllGlobals();
});

function linkReq(taskId: string, superuser = false) {
  return {
    method: 'POST' as const,
    url: `/diagrams/${DIAGRAM_B}/nodes/${NODE_B}/link-entity`,
    headers: as(superuser),
    payload: { ref_entity_type: 'bam.task', ref_entity_id: taskId },
  };
}

describe('linking a node to a Bam task', () => {
  it("refuses a task in another org's project", async () => {
    const app = await buildApp();
    const res = await app.inject(linkReq(TASK_A));
    expect(res.statusCode).toBe(404);
    expect(state.updates).toHaveLength(0);
  });

  it('refuses a same-org task in a project the user is not a member of', async () => {
    const app = await buildApp();
    const res = await app.inject(linkReq(TASK_B_OTHER));
    expect(res.statusCode).toBe(404);
    expect(state.updates).toHaveLength(0);
  });

  it("links a task in one of the user's own projects", async () => {
    const app = await buildApp();
    const res = await app.inject(linkReq(TASK_B));
    expect(res.statusCode).toBe(200);
    expect(state.updates).toHaveLength(1);
    expect(dualReadBodies()).toEqual([
      expect.objectContaining({
        user_id: USER_B,
        permission_id: 'bam.task.update',
        scope: { org_id: ORG_B, project_id: PROJECT_B },
      }),
    ]);
  });

  it('refuses a project member who may not edit tasks (Viewer or Guest)', async () => {
    taskUpdateDecision = 'deny';
    const app = await buildApp();
    const res = await app.inject(linkReq(TASK_B));
    expect(res.statusCode).toBe(404);
    expect(state.updates).toHaveLength(0);
  });

  it('refuses the link when the permission check cannot be completed', async () => {
    taskUpdateDecision = 'down';
    const app = await buildApp();
    const res = await app.inject(linkReq(TASK_B));
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('PERMISSION_CHECK_UNAVAILABLE');
    expect(state.updates).toHaveLength(0);
  });

  it('refuses creating a node linked to a task the member may not edit', async () => {
    taskUpdateDecision = 'deny';
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/diagrams/${DIAGRAM_B}/nodes`,
      headers: as(),
      payload: { label: 'x', ref_entity_type: 'bam.task', ref_entity_id: TASK_B },
    });
    expect(res.statusCode).toBe(404);
    expect(state.inserts).toHaveLength(0);
  });

  it('lets a SuperUser link any task in the org', async () => {
    const app = await buildApp();
    const res = await app.inject(linkReq(TASK_B_OTHER, true));
    expect(res.statusCode).toBe(200);
  });

  it("refuses a SuperUser linking another org's task", async () => {
    const app = await buildApp();
    const res = await app.inject(linkReq(TASK_A, true));
    expect(res.statusCode).toBe(404);
  });

  it('refuses creating a node linked to a foreign task', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/diagrams/${DIAGRAM_B}/nodes`,
      headers: as(),
      payload: { label: 'x', ref_entity_type: 'bam.task', ref_entity_id: TASK_A },
    });
    expect(res.statusCode).toBe(404);
    expect(state.inserts).toHaveLength(0);
  });

  it('refuses a PATCH that points a node at a foreign task', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'PATCH',
      url: `/diagrams/${DIAGRAM_B}/nodes/${NODE_B}`,
      headers: as(),
      payload: { label: 'x', ref_entity_type: 'bam.task', ref_entity_id: TASK_A },
    });
    expect(res.statusCode).toBe(404);
    expect(state.updates).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a generate spec with a foreign task before writing anything', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/diagrams/${DIAGRAM_B}/generate`,
      headers: as(),
      payload: {
        nodes: [
          { ref: 'a', label: 'ok', ref_entity_type: 'bam.task', ref_entity_id: TASK_B },
          { ref: 'b', label: 'x', ref_entity_type: 'bam.task', ref_entity_id: TASK_A },
        ],
        auto_layout: false,
      },
    });
    expect(res.statusCode).toBe(404);
    expect(state.inserts).toHaveLength(0);
  });

  it('still accepts other link types as display-only pointers', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/diagrams/${DIAGRAM_B}/nodes/${NODE_B}/link-entity`,
      headers: as(),
      payload: { ref_entity_type: 'beacon.entry', ref_entity_id: TASK_A },
    });
    expect(res.statusCode).toBe(200);
  });
});

describe('two-way task sync stays inside one org', () => {
  it('a label edit sends the org and user with the sync', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'PATCH',
      url: `/diagrams/${DIAGRAM_B}/nodes/${NODE_B}`,
      headers: as(),
      payload: { label: 'renamed' },
    });
    expect(res.statusCode).toBe(200);
    const sync = fetchMock.mock.calls.find((c) => String(c[0]).includes('/internal/sync-from-blueprint'));
    expect(sync).toBeDefined();
    const body = JSON.parse(String((sync![1] as RequestInit).body));
    expect(body).toMatchObject({ task_id: TASK_A, org_id: ORG_B, user_id: USER_B, title: 'renamed' });
  });

  it('logs when the api refuses the sync payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockImplementation(async () => new Response('{}', { status: 400 }));
    try {
      const app = await buildApp();
      const res = await app.inject({
        method: 'PATCH',
        url: `/diagrams/${DIAGRAM_B}/nodes/${NODE_B}`,
        headers: as(),
        payload: { label: 'renamed' },
      });
      expect(res.statusCode).toBe(200);
      await vi.waitFor(() => expect(warn).toHaveBeenCalled());
      expect(String(warn.mock.calls[0]![0])).toContain('HTTP 400');
    } finally {
      warn.mockRestore();
    }
  });

  it('does not log the 404 the api gives when the editor may not edit the task', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockImplementation(async () => new Response('{}', { status: 404 }));
    try {
      const app = await buildApp();
      await app.inject({
        method: 'PATCH',
        url: `/diagrams/${DIAGRAM_B}/nodes/${NODE_B}`,
        headers: as(),
        payload: { label: 'renamed' },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('an incoming task update without an org is refused', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/internal/sync-from-task',
      headers: { 'x-internal-secret': 's'.repeat(40) },
      payload: { task_id: TASK_A, title: 'new' },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(state.updates).toHaveLength(0);
  });

  it("an incoming task update only touches nodes in the task's org", async () => {
    const { applyTaskSyncToNodes } = await import('../src/services/cross-product.service.js');
    const result = await applyTaskSyncToNodes(TASK_A, ORG_A, { title: 'new title' });
    expect(result.affected_diagrams).toEqual([DIAGRAM_A]);
    expect(state.updates).toHaveLength(1);
  });

  it('the promote plan does not treat a foreign task as an existing link', async () => {
    const { planPromoteGraph } = await import('../src/services/diagram.service.js');
    const plan = await planPromoteGraph(ORG_B, DIAGRAM_B, { project_id: PROJECT_B });
    const entry = plan.tasks_to_create.find((t) => t.blueprint_node_id === NODE_B);
    expect(entry?.existing_task_id).toBeNull();
  });
});
