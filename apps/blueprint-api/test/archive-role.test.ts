import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Archiving a diagram hides it from everyone's default list. The diagram's
// creator may archive it; anyone else's diagram needs an org admin or owner
// (or a SuperUser); viewers and guests never can. Browser sessions carry no
// API-key scope, so requireScope('admin') alone did not decide this.

const ORG = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const CREATOR = 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2';
const OTHER = 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3';
const DIAGRAM = 'a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4';

const { archiveDiagram } = vi.hoisted(() => ({
  archiveDiagram: vi.fn(async (_org: string, id: string) => ({ id, is_archived: true })),
}));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => {
  const diagram = {
    id: 'a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4',
    org_id: 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
    created_by: 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2',
    visibility: 'organization',
  };
  const chain: any = {};
  for (const m of ['from', 'where', 'orderBy']) chain[m] = () => chain;
  chain.limit = async () => [diagram];
  return { db: { select: () => chain }, connection: { end: vi.fn() } };
});
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/services/diagram.service.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, archiveDiagram };
});
vi.mock('../src/services/node.service.js', () => ({}));
vi.mock('../src/services/edge.service.js', () => ({}));
vi.mock('../src/services/layout.service.js', () => ({}));
vi.mock('../src/services/export.service.js', () => ({}));
vi.mock('../src/services/import.service.js', () => ({}));
vi.mock('../src/lib/broadcast.js', () => ({ broadcastToDiagram: vi.fn() }));
vi.mock('@bigbluebam/shared', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, publishBoltEvent: vi.fn(async () => undefined) };
});

import diagramRoutes from '../src/routes/diagrams.routes.js';

let current = { id: OTHER, role: 'member', is_superuser: false };

describe('POST /diagrams/:id/archive', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('redis', { publish: vi.fn() } as any);
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = { ...current, org_id: ORG, active_org_id: ORG, api_key_scope: null };
    });
    await app.register(diagramRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => archiveDiagram.mockClear());

  it("a member cannot archive someone else's diagram", async () => {
    current = { id: OTHER, role: 'member', is_superuser: false };
    const res = await app.inject({ method: 'POST', url: `/diagrams/${DIAGRAM}/archive` });
    expect(res.statusCode).toBe(403);
    expect(archiveDiagram).not.toHaveBeenCalled();
  });

  for (const role of ['viewer', 'guest']) {
    it(`an org ${role} cannot archive, even their own diagram`, async () => {
      current = { id: CREATOR, role, is_superuser: false };
      const res = await app.inject({ method: 'POST', url: `/diagrams/${DIAGRAM}/archive` });
      expect(res.statusCode).toBe(403);
      expect(archiveDiagram).not.toHaveBeenCalled();
    });
  }

  it('the creator can archive their own diagram', async () => {
    current = { id: CREATOR, role: 'member', is_superuser: false };
    const res = await app.inject({ method: 'POST', url: `/diagrams/${DIAGRAM}/archive` });
    expect(res.statusCode).toBe(200);
    expect(archiveDiagram).toHaveBeenCalledTimes(1);
  });

  for (const role of ['admin', 'owner']) {
    it(`an org ${role} can archive anyone's diagram`, async () => {
      current = { id: OTHER, role, is_superuser: false };
      const res = await app.inject({ method: 'POST', url: `/diagrams/${DIAGRAM}/archive` });
      expect(res.statusCode).toBe(200);
      expect(archiveDiagram).toHaveBeenCalledTimes(1);
    });
  }
});
