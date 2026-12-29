import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// GET /boards/:id/export/:format renders user-authored scene content. PNG is
// shown inline; SVG is a download. Both carry nosniff and a sandboxing CSP,
// and a board name cannot break out of the Content-Disposition filename.

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/middleware/authorize.js', () => ({
  requireBoardAccess: () => async (request: FastifyRequest) => {
    (request as unknown as { board: unknown }).board = { id: 'b1', name: 'Plan "Q1"\r\nX-Injected: 1' };
  },
  requireBoardEditAccess: () => async () => {},
}));
vi.mock('../src/middleware/dual-read.js', () => ({ shadowOnly: () => async () => {} }));
vi.mock('../src/services/element.service.js', () => ({}));
vi.mock('../src/services/element-snapshot.service.js', () => ({
  BOARD_ELEMENT_SOFT_LIMIT: 5000,
  BOARD_ELEMENT_HARD_LIMIT: 10000,
}));
vi.mock('../src/ws/persistence.js', () => ({
  loadScene: vi.fn(async () => ({ elements: [{ id: 'e1' }], appState: {}, files: {} })),
  saveScene: vi.fn(),
}));
vi.mock('../src/services/export.service.js', () => ({
  sceneToSvg: vi.fn(() => '<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
  sceneToPng: vi.fn(async () => Buffer.from('PNG')),
}));

import elementRoutes from '../src/routes/element.routes.js';

describe('Board export headers', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.decorate('requireCan', () => async () => {});
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = { id: 'u1', org_id: 'o1', role: 'member', is_superuser: false };
    });
    await app.register(elementRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  it('serves the SVG export as a sandboxed download', async () => {
    const res = await app.inject({ method: 'GET', url: '/boards/b1/export/svg' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/svg+xml');
    expect(String(res.headers['content-disposition'])).toMatch(/^attachment; filename="Plan Q1X-Injected: 1\.svg"/);
    expect(res.headers['x-injected']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(String(res.headers['content-security-policy'])).toContain('sandbox');
  });

  it('keeps the PNG export inline', async () => {
    const res = await app.inject({ method: 'GET', url: '/boards/b1/export/png' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(String(res.headers['content-disposition'])).toMatch(/^inline; filename=/);
    expect(String(res.headers['content-security-policy'])).toContain('sandbox');
  });
});
