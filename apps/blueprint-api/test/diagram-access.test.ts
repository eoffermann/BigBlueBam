// Who can see and change a Blueprint diagram.
//
// private      the creator and collaborators only; only the creator or an
//              'owner' collaborator manages collaborators.
// project      the creator, collaborators, members of its project, org
//              admins/owners and SuperUsers (org-wide when it has no project).
// organization everyone in the org.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import { mockDb, resetState, state, testEnv, type Row } from './_db-emulator.js';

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

void mockDb;
void testEnv;

const ORG = '00000000-0000-4000-8000-000000000001';
const OTHER_ORG = '00000000-0000-4000-8000-000000000002';
const CREATOR = '00000000-0000-4000-8000-0000000000a1';
const EDITOR = '00000000-0000-4000-8000-0000000000a2';
const CO_OWNER = '00000000-0000-4000-8000-0000000000a3';
const VIEWER = '00000000-0000-4000-8000-0000000000a4';
const COMMENTER = '00000000-0000-4000-8000-0000000000a5';
const OUTSIDER = '00000000-0000-4000-8000-0000000000c1';
const PROJECT_MEMBER = '00000000-0000-4000-8000-0000000000c2';
const ORG_ADMIN = '00000000-0000-4000-8000-0000000000c3';
const PROJECT_ADMIN = '00000000-0000-4000-8000-0000000000c4';
const FOREIGN_USER = '00000000-0000-4000-8000-0000000000f1';
const PRIVATE = '00000000-0000-4000-8000-0000000000d1';
const PROJECT_DIAGRAM = '00000000-0000-4000-8000-0000000000d2';
const LOOSE_PROJECT_DIAGRAM = '00000000-0000-4000-8000-0000000000d3';
const PROJECT = '00000000-0000-4000-8000-0000000000e1';

function diagram(id: string, visibility: string, projectId: string | null): Row {
  return {
    id,
    org_id: ORG,
    created_by: CREATOR,
    visibility,
    project_id: projectId,
    name: `Diagram ${id.slice(-2)}`,
    is_archived: false,
  };
}

function tables(): Record<string, Row[]> {
  return {
    blueprint_diagrams: [
      diagram(PRIVATE, 'private', null),
      diagram(PROJECT_DIAGRAM, 'project', PROJECT),
      diagram(LOOSE_PROJECT_DIAGRAM, 'project', null),
    ],
    blueprint_collaborators: [
      { id: 'c1', diagram_id: PRIVATE, user_id: EDITOR, role: 'editor' },
      { id: 'c2', diagram_id: PRIVATE, user_id: CO_OWNER, role: 'owner' },
      { id: 'c3', diagram_id: PRIVATE, user_id: VIEWER, role: 'viewer' },
      { id: 'c4', diagram_id: PRIVATE, user_id: COMMENTER, role: 'commenter' },
      // People outside PROJECT who were shared the project diagram directly.
      { id: 'c5', diagram_id: PROJECT_DIAGRAM, user_id: VIEWER, role: 'viewer' },
      { id: 'c6', diagram_id: PROJECT_DIAGRAM, user_id: COMMENTER, role: 'commenter' },
      { id: 'c7', diagram_id: PROJECT_DIAGRAM, user_id: EDITOR, role: 'editor' },
    ],
    blueprint_diagram_versions: [
      { id: 'v1', diagram_id: PRIVATE, version_number: 1, snapshot: { nodes: [{ label: 'PRIVATE NODE' }], edges: [] } },
    ],
    blueprint_comments: [{ id: 'cm1', diagram_id: PRIVATE, author_id: CREATOR, body: 'PRIVATE COMMENT' }],
    blueprint_stars: [{ diagram_id: PRIVATE, user_id: OUTSIDER }],
    blueprint_nodes: [],
    blueprint_edges: [],
    project_memberships: [
      { project_id: PROJECT, user_id: PROJECT_MEMBER, role: 'member' },
      { project_id: PROJECT, user_id: PROJECT_ADMIN, role: 'admin' },
    ],
    organization_memberships: [
      { id: 'm1', user_id: OUTSIDER, org_id: ORG },
      { id: 'm2', user_id: PROJECT_MEMBER, org_id: ORG },
      { id: 'm3', user_id: FOREIGN_USER, org_id: OTHER_ORG },
    ],
    users: [],
  };
}

function snapshot(diagramId: string, userId: string) {
  return { method: 'POST' as const, url: `/v1/diagrams/${diagramId}/versions`, headers: as(userId), payload: {} };
}

function comment(diagramId: string, userId: string) {
  return {
    method: 'POST' as const,
    url: `/v1/diagrams/${diagramId}/comments`,
    headers: as(userId),
    payload: { body: 'hi' },
  };
}

function addCollaborator(diagramId: string, headers: Record<string, string>) {
  return {
    method: 'POST' as const,
    url: `/v1/diagrams/${diagramId}/collaborators`,
    headers,
    payload: { user_id: OUTSIDER, role: 'viewer' },
  };
}

function as(id: string, role = 'member') {
  return { 'x-test-user': JSON.stringify({ id, org_id: ORG, role, is_superuser: false, api_key_scope: null }) };
}

async function buildApp() {
  const app = Fastify();
  app.decorate('redis', {} as never);
  const { default: diagramRoutes } = await import('../src/routes/diagrams.routes.js');
  await app.register(diagramRoutes, { prefix: '/v1' });
  await app.ready();
  return app;
}

beforeEach(() => {
  resetState(tables());
  state.writeResult = [{ id: 'written', role: 'editor' }];
});

describe('private diagrams are limited to the creator and collaborators', () => {
  it('a non-collaborator cannot add themselves as owner', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/v1/diagrams/${PRIVATE}/collaborators`,
      headers: as(OUTSIDER),
      payload: { user_id: OUTSIDER, role: 'owner' },
    });
    expect(res.statusCode).toBe(403);
    expect(state.inserts).toHaveLength(0);
  });

  it('an editor collaborator cannot promote themselves to owner', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/v1/diagrams/${PRIVATE}/collaborators`,
      headers: as(EDITOR),
      payload: { user_id: EDITOR, role: 'owner' },
    });
    expect(res.statusCode).toBe(403);
    expect(state.inserts).toHaveLength(0);
  });

  it('an org admin who is not a collaborator cannot add collaborators', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/v1/diagrams/${PRIVATE}/collaborators`,
      headers: as(ORG_ADMIN, 'admin'),
      payload: { user_id: ORG_ADMIN, role: 'owner' },
    });
    expect(res.statusCode).toBe(403);
    expect(state.inserts).toHaveLength(0);
  });

  for (const [method, path, payload] of [
    ['GET', 'versions', undefined],
    ['POST', 'versions', {}],
    ['POST', 'versions/1/restore', undefined],
    ['GET', 'comments', undefined],
    ['POST', 'comments', { body: 'hi' }],
    ['PATCH', 'comments/cm1', { resolved: true }],
    ['GET', 'collaborators', undefined],
    ['DELETE', `collaborators/${EDITOR}`, undefined],
    ['POST', 'star', undefined],
    ['POST', 'archive', undefined],
  ] as const) {
    it(`a non-collaborator is refused ${method} /${path}`, async () => {
      const app = await buildApp();
      const res = await app.inject({
        method,
        url: `/v1/diagrams/${PRIVATE}/${path}`,
        headers: as(OUTSIDER),
        ...(payload !== undefined ? { payload } : {}),
      });
      expect(res.statusCode).toBe(403);
      expect(res.body).not.toContain('PRIVATE NODE');
      expect(res.body).not.toContain('PRIVATE COMMENT');
      expect(state.inserts).toHaveLength(0);
      expect(state.updates).toHaveLength(0);
      expect(state.deletes).toHaveLength(0);
    });
  }

  it('the starred list leaves out a private diagram the user cannot read', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/v1/diagrams?starred=true', headers: as(OUTSIDER) });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual([]);
  });

  it('the creator adds an org member as a collaborator', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/v1/diagrams/${PRIVATE}/collaborators`,
      headers: as(CREATOR),
      payload: { user_id: OUTSIDER, role: 'viewer' },
    });
    expect(res.statusCode).toBe(201);
    expect(state.inserts).toHaveLength(1);
  });

  it('an owner collaborator adds an org member as a collaborator', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/v1/diagrams/${PRIVATE}/collaborators`,
      headers: as(CO_OWNER),
      payload: { user_id: OUTSIDER, role: 'editor' },
    });
    expect(res.statusCode).toBe(201);
  });

  it('a user from another org cannot be added as a collaborator', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/v1/diagrams/${PRIVATE}/collaborators`,
      headers: as(CREATOR),
      payload: { user_id: FOREIGN_USER, role: 'viewer' },
    });
    expect(res.statusCode).toBe(400);
    expect(state.inserts).toHaveLength(0);
  });

  it('a collaborator can leave the diagram', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/diagrams/${PRIVATE}/collaborators/${VIEWER}`,
      headers: as(VIEWER),
    });
    expect(res.statusCode).toBe(200);
  });

  it('an editor collaborator reads versions and takes a snapshot', async () => {
    const app = await buildApp();
    const list = await app.inject({ method: 'GET', url: `/v1/diagrams/${PRIVATE}/versions`, headers: as(EDITOR) });
    expect(list.statusCode).toBe(200);
    const snap = await app.inject({
      method: 'POST',
      url: `/v1/diagrams/${PRIVATE}/versions`,
      headers: as(EDITOR),
      payload: {},
    });
    expect(snap.statusCode).toBe(201);
  });

  it('a viewer collaborator reads comments but cannot add one', async () => {
    const app = await buildApp();
    const list = await app.inject({ method: 'GET', url: `/v1/diagrams/${PRIVATE}/comments`, headers: as(VIEWER) });
    expect(list.statusCode).toBe(200);
    const add = await app.inject({
      method: 'POST',
      url: `/v1/diagrams/${PRIVATE}/comments`,
      headers: as(VIEWER),
      payload: { body: 'hi' },
    });
    expect(add.statusCode).toBe(403);
  });

  it('a commenter collaborator adds a comment but cannot rewrite the creator\'s', async () => {
    const app = await buildApp();
    const add = await app.inject({
      method: 'POST',
      url: `/v1/diagrams/${PRIVATE}/comments`,
      headers: as(COMMENTER),
      payload: { body: 'hi' },
    });
    expect(add.statusCode).toBe(201);
    const edit = await app.inject({
      method: 'PATCH',
      url: `/v1/diagrams/${PRIVATE}/comments/cm1`,
      headers: as(COMMENTER),
      payload: { body: 'changed' },
    });
    expect(edit.statusCode).toBe(403);
  });

  it('an editor collaborator cannot change visibility', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/diagrams/${PRIVATE}`,
      headers: as(EDITOR),
      payload: { visibility: 'organization' },
    });
    expect(res.statusCode).toBe(403);
    expect(state.updates).toHaveLength(0);
  });
});

describe('project diagrams are limited to project members', () => {
  it('a non-member cannot read a project diagram', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/v1/diagrams/${PROJECT_DIAGRAM}/graph`, headers: as(OUTSIDER) });
    expect(res.statusCode).toBe(403);
  });

  it('a project member reads a project diagram', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: `/v1/diagrams/${PROJECT_DIAGRAM}/graph`,
      headers: as(PROJECT_MEMBER),
    });
    expect(res.statusCode).toBe(200);
  });

  it('an org admin reads a project diagram', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: `/v1/diagrams/${PROJECT_DIAGRAM}/graph`,
      headers: as(ORG_ADMIN, 'admin'),
    });
    expect(res.statusCode).toBe(200);
  });

  it('a project diagram with no project stays open to the org', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: `/v1/diagrams/${LOOSE_PROJECT_DIAGRAM}/graph`,
      headers: as(OUTSIDER),
    });
    expect(res.statusCode).toBe(200);
  });

  it('the diagram list shows a non-member only what they can read', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/v1/diagrams', headers: as(OUTSIDER) });
    const ids = (res.json().data as Array<{ id: string }>).map((d) => d.id);
    expect(ids).toEqual([LOOSE_PROJECT_DIAGRAM]);
    const member = await app.inject({ method: 'GET', url: '/v1/diagrams', headers: as(PROJECT_MEMBER) });
    const memberIds = (member.json().data as Array<{ id: string }>).map((d) => d.id).sort();
    expect(memberIds).toEqual([PROJECT_DIAGRAM, LOOSE_PROJECT_DIAGRAM].sort());
  });
});

describe('people shared a project diagram directly get the role they were given', () => {
  it('a viewer collaborator outside the project reads it but cannot edit or comment', async () => {
    const app = await buildApp();
    const read = await app.inject({ method: 'GET', url: `/v1/diagrams/${PROJECT_DIAGRAM}/graph`, headers: as(VIEWER) });
    expect(read.statusCode).toBe(200);
    expect((await app.inject(snapshot(PROJECT_DIAGRAM, VIEWER))).statusCode).toBe(403);
    expect((await app.inject(comment(PROJECT_DIAGRAM, VIEWER))).statusCode).toBe(403);
    const archive = await app.inject({
      method: 'POST',
      url: `/v1/diagrams/${PROJECT_DIAGRAM}/archive`,
      headers: as(VIEWER),
    });
    expect(archive.statusCode).toBe(403);
    expect(state.inserts).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });

  it('a commenter collaborator outside the project comments but cannot edit', async () => {
    const app = await buildApp();
    expect((await app.inject(comment(PROJECT_DIAGRAM, COMMENTER))).statusCode).toBe(201);
    expect((await app.inject(snapshot(PROJECT_DIAGRAM, COMMENTER))).statusCode).toBe(403);
  });

  it('an editor collaborator outside the project edits it', async () => {
    const app = await buildApp();
    expect((await app.inject(snapshot(PROJECT_DIAGRAM, EDITOR))).statusCode).toBe(201);
  });

  it('a project member still edits it', async () => {
    const app = await buildApp();
    expect((await app.inject(snapshot(PROJECT_DIAGRAM, PROJECT_MEMBER))).statusCode).toBe(201);
  });
});

describe('who manages sharing on a non-private diagram', () => {
  it('an admin of the diagram project adds a collaborator', async () => {
    const app = await buildApp();
    const res = await app.inject(addCollaborator(PROJECT_DIAGRAM, as(PROJECT_ADMIN)));
    expect(res.statusCode).toBe(201);
    expect(state.inserts).toHaveLength(1);
  });

  it('an org admin adds a collaborator', async () => {
    const app = await buildApp();
    const res = await app.inject(addCollaborator(PROJECT_DIAGRAM, as(ORG_ADMIN, 'admin')));
    expect(res.statusCode).toBe(201);
  });

  it('a plain project member does not', async () => {
    const app = await buildApp();
    const res = await app.inject(addCollaborator(PROJECT_DIAGRAM, as(PROJECT_MEMBER)));
    expect(res.statusCode).toBe(403);
    expect(state.inserts).toHaveLength(0);
  });

  it('a project admin does not manage a private diagram they are not shared', async () => {
    resetState({
      ...tables(),
      blueprint_diagrams: [{ ...diagram(PRIVATE, 'private', PROJECT) }],
    });
    const app = await buildApp();
    const res = await app.inject(addCollaborator(PRIVATE, as(PROJECT_ADMIN)));
    expect(res.statusCode).toBe(403);
    expect(state.inserts).toHaveLength(0);
  });

  it('GET /diagrams/:id tells the caller what they may do', async () => {
    const app = await buildApp();
    const member = await app.inject({ method: 'GET', url: `/v1/diagrams/${PROJECT_DIAGRAM}`, headers: as(PROJECT_MEMBER) });
    expect(member.json().data.my_access).toEqual({
      level: 'editor',
      can_comment: true,
      can_edit: true,
      can_manage: false,
    });
    const admin = await app.inject({ method: 'GET', url: `/v1/diagrams/${PROJECT_DIAGRAM}`, headers: as(PROJECT_ADMIN) });
    expect(admin.json().data.my_access).toMatchObject({ level: 'owner', can_manage: true });
    const viewer = await app.inject({ method: 'GET', url: `/v1/diagrams/${PROJECT_DIAGRAM}`, headers: as(VIEWER) });
    expect(viewer.json().data.my_access).toMatchObject({ level: 'viewer', can_edit: false, can_manage: false });
  });
});
