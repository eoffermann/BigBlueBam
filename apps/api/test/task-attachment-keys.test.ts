import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// POST /tasks/:id/attachments records a storage key on a task. The key must be
// one POST /upload returned for the caller's org (uploads/<org>/<file>), so a
// task attachment can only point at that org's own files.

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TASK = '44444444-4444-4444-8444-444444444444';
const UUID_1 = '11111111-1111-4111-8111-111111111111';

const { inserted } = vi.hoisted(() => ({ inserted: [] as Array<Record<string, unknown>> }));

vi.mock('../src/db/index.js', () => ({
  db: {
    insert: () => ({
      values: (v: Record<string, unknown>) => ({
        returning: async () => {
          inserted.push(v);
          return [{ id: 'att-1', ...v }];
        },
      }),
    }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    select: () => ({ from: () => ({ where: () => ({ orderBy: async () => [], limit: async () => [] }) }) }),
    delete: () => ({ where: async () => undefined }),
    execute: vi.fn(async () => []),
  },
  connection: { end: vi.fn() },
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/middleware/authorize.js', () => ({
  requireProjectAccessForEntity: () => async () => {},
}));
vi.mock('../src/middleware/dual-read.js', () => ({
  shadowOnly: () => async () => {},
}));

import attachmentRoutes from '../src/routes/attachment.routes.js';

describe('POST /tasks/:id/attachments storage keys', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.decorate('requireCan', () => async () => {});
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = { id: 'u1', org_id: ORG_A, role: 'member', is_superuser: false };
    });
    await app.register(attachmentRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    inserted.length = 0;
  });

  const post = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `/tasks/${TASK}/attachments`, payload });

  it("records a key from the caller's own org uploads", async () => {
    const key = `uploads/${ORG_A}/${UUID_1}-spec.pdf`;
    const res = await post({ filename: 'spec.pdf', size_bytes: 10, storage_key: key });
    expect(res.statusCode).toBe(201);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!.storage_key).toBe(key);
  });

  for (const [label, key] of [
    ["another org's upload", `uploads/${ORG_B}/${UUID_1}-spec.pdf`],
    ['an upload stored before keys carried an org', `uploads/${UUID_1}-spec.pdf`],
    ['a key outside the uploads prefix', `${ORG_A}/bin/${UUID_1}/x.pdf`],
    ['a key with dot segments', `uploads/${ORG_A}/../${ORG_B}/x.pdf`],
  ] as const) {
    it(`refuses ${label} as storage_key`, async () => {
      const res = await post({ filename: 'x.pdf', size_bytes: 10, storage_key: key });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.details[0].field).toBe('storage_key');
      expect(inserted).toHaveLength(0);
    });
  }

  it("refuses another org's upload as thumbnail_key", async () => {
    const res = await post({
      filename: 'x.png',
      size_bytes: 10,
      storage_key: `uploads/${ORG_A}/${UUID_1}-x.png`,
      thumbnail_key: `uploads/${ORG_B}/${UUID_1}-thumb.png`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details[0].field).toBe('thumbnail_key');
    expect(inserted).toHaveLength(0);
  });
});
