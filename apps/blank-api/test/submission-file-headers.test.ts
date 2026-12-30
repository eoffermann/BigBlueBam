import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { Readable } from 'node:stream';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// GET /submissions/:id/files/:idx streams a file a form respondent uploaded.
// Images and PDF preview inline; any other type, and any document type that
// can run script, is a sandboxed download.

const { files } = vi.hoisted(() => ({
  files: [
    { filename: 'photo.png', storage_key: 'blank/o1/f1/1-photo.png', content_type: 'image/png' },
    { filename: 'page.html', storage_key: 'blank/o1/f1/2-page.html', content_type: 'text/html' },
    { filename: 'data.csv', storage_key: 'blank/o1/f1/3-data.csv', content_type: 'text/csv' },
    { filename: 'other.pdf', storage_key: 'blank/o2/f9/4-other.pdf', content_type: 'application/pdf' },
    { filename: 'dump', storage_key: 'backups/platform/x.dump', content_type: 'application/octet-stream' },
    { filename: 'sibling.pdf', storage_key: 'blank/o1/f2/5-sibling.pdf', content_type: 'application/pdf' },
  ],
}));

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
  requireMinRole: () => async () => {},
}));
vi.mock('../src/services/submission.service.js', () => ({
  getSubmission: vi.fn(async () => ({ id: 's1', form_id: 'f1', processed_files: { files } })),
}));
vi.mock('../src/lib/storage.js', () => ({
  getFileStream: vi.fn(async () => ({
    stream: Readable.from([Buffer.from('BYTES')]),
    contentType: 'application/octet-stream',
    size: 5,
  })),
}));

import submissionRoutes from '../src/routes/submissions.routes.js';

describe('Blank submission file headers', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.decorate('requireCan', () => async () => {});
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = { id: 'u1', org_id: 'o1', role: 'member', is_superuser: false };
    });
    await app.register(submissionRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  it('previews an uploaded image inline', async () => {
    const res = await app.inject({ method: 'GET', url: '/submissions/s1/files/0' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['content-disposition']).toBe('inline; filename="photo.png"');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(String(res.headers['content-security-policy'])).toContain('sandbox');
  });

  it('serves an uploaded HTML file as a sandboxed download', async () => {
    const res = await app.inject({ method: 'GET', url: '/submissions/s1/files/1' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-disposition']).toBe('attachment; filename="page.html"');
    expect(String(res.headers['content-security-policy'])).toContain('sandbox');
  });

  it('serves other data files as downloads under their own type', async () => {
    const res = await app.inject({ method: 'GET', url: '/submissions/s1/files/2' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv');
    expect(res.headers['content-disposition']).toBe('attachment; filename="data.csv"');
  });

  it("only streams objects uploaded to the submission's own form", async () => {
    for (const idx of [3, 4, 5]) {
      const res = await app.inject({ method: 'GET', url: `/submissions/s1/files/${idx}` });
      expect(res.statusCode).toBe(404);
    }
  });
});
