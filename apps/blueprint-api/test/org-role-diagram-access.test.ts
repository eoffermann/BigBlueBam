// The caller's org role decides what they may do in Blueprint, the way the
// role defaults decide for every other app: Member and above create and
// edit; a Viewer reads and comments; a Guest gets no Blueprint access. A
// per-diagram collaborator row, project membership or authorship never
// lifts a Viewer above commenting.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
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
vi.mock('../src/lib/broadcast.js', () => ({
  broadcastToDiagram: vi.fn(async () => {}),
  broadcastAwareness: vi.fn(async () => {}),
  awarenessChannel: (id: string) => `blueprint:awareness:${id}`,
  awarenessColor: () => '#000000',
}));
vi.mock('ioredis', () => ({
  default: class {
    status = 'wait';
    async connect() {}
    async subscribe() {}
    async unsubscribe() {}
    on() {}
    disconnect() {}
  },
}));

void mockDb;
void testEnv;

const ORG = '00000000-0000-4000-8000-000000000001';
const OWNER = '00000000-0000-4000-8000-0000000000b1';
const ACTOR = '00000000-0000-4000-8000-0000000000b2';
const ORG_DIAGRAM = '00000000-0000-4000-8000-0000000000d1';
const SHARED_DIAGRAM = '00000000-0000-4000-8000-0000000000d2';
const OWN_DIAGRAM = '00000000-0000-4000-8000-0000000000d3';
const NODE_A = '00000000-0000-4000-8000-0000000000a1';
const NODE_B = '00000000-0000-4000-8000-0000000000a2';

function diagram(id: string, visibility: string, createdBy: string): Row {
  return {
    id,
    org_id: ORG,
    created_by: createdBy,
    visibility,
    project_id: null,
    name: `Diagram ${id.slice(-2)}`,
    is_archived: false,
  };
}

function tables(): Record<string, Row[]> {
  return {
    blueprint_diagrams: [
      diagram(ORG_DIAGRAM, 'organization', OWNER),
      diagram(SHARED_DIAGRAM, 'private', OWNER),
      // Created back when the actor was a Member.
      diagram(OWN_DIAGRAM, 'organization', ACTOR),
    ],
    blueprint_collaborators: [{ id: 'c1', diagram_id: SHARED_DIAGRAM, user_id: ACTOR, role: 'editor' }],
    blueprint_diagram_versions: [],
    blueprint_comments: [],
    blueprint_stars: [],
    blueprint_nodes: [
      { id: NODE_A, diagram_id: ORG_DIAGRAM, label: 'a' },
      { id: NODE_B, diagram_id: ORG_DIAGRAM, label: 'b' },
    ],
    blueprint_edges: [],
    blueprint_templates: [],
    project_memberships: [],
    organization_memberships: [],
    users: [],
  };
}

function as(role: string) {
  return {
    'x-test-user': JSON.stringify({ id: ACTOR, org_id: ORG, role, is_superuser: false, api_key_scope: null }),
  };
}

async function buildApp() {
  const app = Fastify();
  app.decorate('redis', {} as never);
  const { default: diagramRoutes } = await import('../src/routes/diagrams.routes.js');
  const { default: nodeRoutes } = await import('../src/routes/nodes.routes.js');
  const { default: edgeRoutes } = await import('../src/routes/edges.routes.js');
  const { default: crossRoutes } = await import('../src/routes/cross-product.routes.js');
  const { default: templateRoutes } = await import('../src/routes/templates.routes.js');
  await app.register(diagramRoutes, { prefix: '/v1' });
  await app.register(nodeRoutes, { prefix: '/v1' });
  await app.register(edgeRoutes, { prefix: '/v1' });
  await app.register(crossRoutes, { prefix: '/v1' });
  await app.register(templateRoutes, { prefix: '/v1' });
  await app.ready();
  return app;
}

const addNode = (id: string, role: string) => ({
  method: 'POST' as const,
  url: `/v1/diagrams/${id}/nodes`,
  headers: as(role),
  payload: { label: 'n' },
});

beforeEach(() => {
  resetState(tables());
  state.writeResult = [{ id: 'written', diagram_id: ORG_DIAGRAM, label: 'n', shape: 'rounded' }];
});

describe('Viewer and Guest cannot change organization diagrams', () => {
  for (const role of ['viewer', 'guest']) {
    it(`an org ${role} is refused adding a node to an organization diagram`, async () => {
      const app = await buildApp();
      const res = await app.inject(addNode(ORG_DIAGRAM, role));
      expect(res.statusCode).toBe(403);
      expect(state.inserts).toHaveLength(0);
    });

    it(`an org ${role} is refused creating a diagram`, async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/v1/diagrams',
        headers: as(role),
        payload: { name: 'New one' },
      });
      expect(res.statusCode).toBe(403);
      expect(state.inserts).toHaveLength(0);
    });

    it(`an org ${role} is refused building a diagram from Bam tasks`, async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/v1/diagrams/from-bam',
        headers: as(role),
        payload: { project_id: '00000000-0000-4000-8000-0000000000e1' },
      });
      expect(res.statusCode).toBe(403);
      expect(state.inserts).toHaveLength(0);
    });

    for (const [method, path, payload] of [
      ['PATCH', '', { name: 'renamed' }],
      ['POST', '/versions', {}],
      ['POST', '/edges', { source_node_id: NODE_A, target_node_id: NODE_B }],
      ['POST', '/layout', {}],
    ] as const) {
      it(`an org ${role} is refused ${method} /diagrams/:id${path}`, async () => {
        const app = await buildApp();
        const res = await app.inject({
          method,
          url: `/v1/diagrams/${ORG_DIAGRAM}${path}`,
          headers: as(role),
          payload,
        });
        expect(res.statusCode).toBe(403);
        expect(state.inserts).toHaveLength(0);
        expect(state.updates).toHaveLength(0);
      });
    }
  }

  it('an org guest is refused commenting on or resolving a comment', async () => {
    const app = await buildApp();
    const post = await app.inject({
      method: 'POST',
      url: `/v1/diagrams/${ORG_DIAGRAM}/comments`,
      headers: as('guest'),
      payload: { body: 'hi' },
    });
    expect(post.statusCode).toBe(403);
    const patch = await app.inject({
      method: 'PATCH',
      url: `/v1/diagrams/${ORG_DIAGRAM}/comments/00000000-0000-4000-8000-0000000000c1`,
      headers: as('guest'),
      payload: { resolved: true },
    });
    expect(patch.statusCode).toBe(403);
    expect(state.inserts).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });

  it('an editor collaborator row does not let an org viewer edit', async () => {
    const app = await buildApp();
    const res = await app.inject(addNode(SHARED_DIAGRAM, 'viewer'));
    expect(res.statusCode).toBe(403);
    expect(state.inserts).toHaveLength(0);
  });

  it('a diagram an org viewer created earlier is read and comment only for them now', async () => {
    const app = await buildApp();
    const res = await app.inject(addNode(OWN_DIAGRAM, 'viewer'));
    expect(res.statusCode).toBe(403);
    const view = await app.inject({ method: 'GET', url: `/v1/diagrams/${OWN_DIAGRAM}`, headers: as('viewer') });
    expect(view.json().data.my_access).toEqual({
      level: 'commenter',
      can_comment: true,
      can_edit: false,
      can_manage: false,
    });
  });
});

describe('an org viewer reads and comments on diagrams', () => {
  it('an org viewer comments on an organization diagram', async () => {
    const app = await buildApp();
    state.writeResult = [{ id: 'written', diagram_id: ORG_DIAGRAM, author_id: ACTOR, body: 'hi' }];
    const res = await app.inject({
      method: 'POST',
      url: `/v1/diagrams/${ORG_DIAGRAM}/comments`,
      headers: as('viewer'),
      payload: { body: 'hi' },
    });
    expect(res.statusCode).toBe(201);
    expect(state.inserts).toHaveLength(1);
  });

  it('an org viewer resolves a comment on an organization diagram', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/diagrams/${ORG_DIAGRAM}/comments/00000000-0000-4000-8000-0000000000c1`,
      headers: as('viewer'),
      payload: { resolved: true },
    });
    expect(res.statusCode).toBe(200);
    expect(state.updates).toHaveLength(1);
  });

  it('reads the list, the diagram and its graph, without edit access', async () => {
    const app = await buildApp();
    const list = await app.inject({ method: 'GET', url: '/v1/diagrams', headers: as('viewer') });
    expect(list.statusCode).toBe(200);
    const ids = (list.json().data as Array<{ id: string }>).map((d) => d.id).sort();
    expect(ids).toEqual([ORG_DIAGRAM, SHARED_DIAGRAM, OWN_DIAGRAM].sort());
    const graph = await app.inject({ method: 'GET', url: `/v1/diagrams/${ORG_DIAGRAM}/graph`, headers: as('viewer') });
    expect(graph.statusCode).toBe(200);
    const one = await app.inject({ method: 'GET', url: `/v1/diagrams/${ORG_DIAGRAM}`, headers: as('viewer') });
    expect(one.json().data.my_access).toMatchObject({ level: 'commenter', can_comment: true, can_edit: false });
  });
});

describe('an org guest gets no Blueprint access', () => {
  for (const path of [
    '/diagrams',
    `/diagrams/${ORG_DIAGRAM}`,
    `/diagrams/${ORG_DIAGRAM}/graph`,
    `/diagrams/${ORG_DIAGRAM}/nodes`,
    `/diagrams/${ORG_DIAGRAM}/edges`,
    `/diagrams/${ORG_DIAGRAM}/export`,
    `/diagrams/${ORG_DIAGRAM}/versions`,
    `/diagrams/${ORG_DIAGRAM}/collaborators`,
    `/diagrams/${ORG_DIAGRAM}/comments`,
    '/templates',
  ]) {
    it(`a guest is refused GET ${path}`, async () => {
      const app = await buildApp();
      const res = await app.inject({ method: 'GET', url: `/v1${path}`, headers: as('guest') });
      expect(res.statusCode).toBe(403);
    });
  }
});

describe('Member and above keep editing', () => {
  for (const role of ['member', 'admin', 'owner']) {
    it(`an org ${role} adds a node to an organization diagram`, async () => {
      const app = await buildApp();
      const res = await app.inject(addNode(ORG_DIAGRAM, role));
      expect(res.statusCode).toBe(201);
      expect(state.inserts).toHaveLength(1);
    });
  }

  it('an org member links two nodes of an organization diagram with an edge', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/v1/diagrams/${ORG_DIAGRAM}/edges`,
      headers: as('member'),
      payload: { source_node_id: NODE_A, target_node_id: NODE_B },
    });
    expect(res.statusCode).toBe(201);
    expect(state.inserts).toHaveLength(1);
  });

  it('an org member creates a diagram', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/v1/diagrams', headers: as('member'), payload: { name: 'x' } });
    expect(res.statusCode).toBe(201);
  });

  it('an org member with an editor collaborator row edits a private diagram', async () => {
    const app = await buildApp();
    const res = await app.inject(addNode(SHARED_DIAGRAM, 'member'));
    expect(res.statusCode).toBe(201);
  });
});

describe('the realtime socket follows the read rule', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify();
    app.decorate('redis', {} as never);
    await app.register(websocket);
    const { default: wsRoutes } = await import('../src/routes/ws.routes.js');
    await app.register(wsRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  async function open(role: string, onOpenSend: unknown[] = []) {
    const frames: Array<Record<string, unknown>> = [];
    let close: { code: number; reason: string } | undefined;
    await app.injectWS('/ws', { headers: as(role) }, {
      onInit(socket) {
        socket.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
        socket.on('close', (code, reason) => {
          close = { code, reason: reason.toString() };
        });
      },
      onOpen(socket) {
        for (const m of onOpenSend) socket.send(JSON.stringify(m));
      },
    });
    const wait = async <T>(get: () => T | undefined, what: string): Promise<T> => {
      for (let i = 0; i < 200; i++) {
        const v = get();
        if (v !== undefined) return v;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`timed out waiting for ${what}; frames ${JSON.stringify(frames)}`);
    };
    return {
      closed: () => wait(() => close, 'close'),
      next: (type: string) => wait(() => frames.find((f) => f.type === type), type),
    };
  }

  it('a guest socket is closed with 4003', async () => {
    const ws = await open('guest', [{ type: 'subscribe', diagram_id: ORG_DIAGRAM }]);
    const closed = await ws.closed();
    expect(closed.code).toBe(4003);
  });

  it('a viewer socket subscribes to an organization diagram', async () => {
    const ws = await open('viewer', [{ type: 'subscribe', diagram_id: ORG_DIAGRAM }]);
    const ack = await ws.next('subscribed');
    expect(ack.diagram_id).toBe(ORG_DIAGRAM);
  });
});
