import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { Readable } from 'node:stream';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// GET /assets/:id/raw serves stored asset bytes. A document type that can run
// script (HTML, SVG, XML) is served as a download in a sandbox, never as an
// inline page; images, PDF, audio and video still preview inline.

const { stored, range } = vi.hoisted(() => ({
  stored: { contentType: 'text/html', name: 'x.html', body: '<p>hello</p>' },
  range: { enabled: false },
}));

vi.mock('../src/env.js', () => ({
  env: { UPLOAD_MAX_FILE_SIZE: 26214400, NODE_ENV: 'test' },
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/services/scan.service.js', () => ({
  resolveScanPolicy: vi.fn(async () => ({ allow_unscanned_access: false })),
  setScanOverride: vi.fn(),
}));
vi.mock('../src/services/asset.service.js', () => {
  class NotFoundError extends Error {}
  class ConflictError extends Error {}
  class StorageError extends Error {}
  class ForbiddenError extends Error {}
  class ValidationError extends Error {}
  return {
    NotFoundError,
    ConflictError,
    StorageError,
    ForbiddenError,
    ValidationError,
    hasRangeSupport: () => range.enabled,
    statServable: vi.fn(async () => ({
      total: Buffer.byteLength(stored.body),
      contentType: stored.contentType,
      filename: stored.name,
    })),
    streamAssetRange: vi.fn(async (_id: string, _org: string, start: number, end: number) => ({
      stream: Readable.from([Buffer.from(stored.body).subarray(start, end + 1)]),
      contentType: stored.contentType,
      size: end - start + 1,
      total: Buffer.byteLength(stored.body),
      filename: stored.name,
    })),
    streamAssetDownload: vi.fn(async () => ({
      stream: Readable.from([Buffer.from(stored.body)]),
      contentType: stored.contentType,
      size: Buffer.byteLength(stored.body),
      filename: stored.name,
    })),
  };
});

import assetRoutes from '../src/routes/assets.routes.js';

function scriptCapable(contentType: string | undefined): boolean {
  const essence = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  return ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/xml', 'application/xml'].includes(essence);
}

const RAW_URL = '/assets/00000000-0000-0000-0000-000000000001/raw';

describe('Bin GET /assets/:id/raw response headers', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.decorate('requireCan', () => async () => {});
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = {
        id: 'member-1',
        org_id: 'org-1',
        role: 'member',
        is_superuser: false,
      };
    });
    await app.register(assetRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    range.enabled = false;
  });

  for (const type of ['text/html', 'image/svg+xml']) {
    it(`serves a clean ${type} asset as a sandboxed download`, async () => {
      stored.contentType = type;
      stored.name = type === 'text/html' ? 'x.html' : 'x.svg';
      const res = await app.inject({ method: 'GET', url: RAW_URL });
      expect(res.statusCode).toBe(200);
      const disposition = String(res.headers['content-disposition'] ?? '');
      const safe = /^attachment/i.test(disposition) || !scriptCapable(res.headers['content-type'] as string);
      expect(safe).toBe(true);
      expect(/^attachment/i.test(disposition)).toBe(true);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(String(res.headers['content-security-policy'])).toContain('sandbox');
    });

    it(`serves a ranged ${type} request as a sandboxed download too`, async () => {
      range.enabled = true;
      stored.contentType = type;
      const res = await app.inject({ method: 'GET', url: RAW_URL, headers: { range: 'bytes=0-3' } });
      expect(res.statusCode).toBe(206);
      expect(String(res.headers['content-disposition'])).toMatch(/^attachment/i);
      expect(String(res.headers['content-security-policy'])).toContain('sandbox');
    });
  }

  it('keeps previewing an image inline', async () => {
    stored.contentType = 'image/png';
    stored.name = 'photo.png';
    stored.body = 'PNGDATA';
    const res = await app.inject({ method: 'GET', url: RAW_URL });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(String(res.headers['content-disposition'])).toMatch(/^inline; filename="photo.png"/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    // Caching is left to the server-wide onSend hook (no-store).
    expect(res.headers['cache-control']).toBeUndefined();
  });

  it('keeps seeking video inline with Range', async () => {
    range.enabled = true;
    stored.contentType = 'video/mp4';
    stored.name = 'clip.mp4';
    stored.body = '0123456789';
    const res = await app.inject({ method: 'GET', url: RAW_URL, headers: { range: 'bytes=2-5' } });
    expect(res.statusCode).toBe(206);
    expect(res.headers['content-type']).toBe('video/mp4');
    expect(res.headers['content-range']).toBe('bytes 2-5/10');
    expect(String(res.headers['content-disposition'])).toMatch(/^inline/);
    expect(res.body).toBe('2345');
  });
});
