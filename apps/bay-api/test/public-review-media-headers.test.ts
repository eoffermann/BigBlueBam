import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { Readable } from 'node:stream';
import Fastify, { type FastifyInstance } from 'fastify';

// GET /public/review/:token/media streams the linked Bin asset to an
// anonymous guest. Video, audio, images and PDF play inline; a document type
// that can run script (HTML, SVG, XML) is a sandboxed download.

const { media } = vi.hoisted(() => ({
  media: { contentType: 'video/mp4', body: '0123456789', range: false },
}));

vi.mock('../src/services/review-link.service.js', () => ({
  getPublicReviewByToken: vi.fn(),
  resolveTokenBinAsset: vi.fn(async () => ({
    bin_asset_id: '00000000-0000-0000-0000-0000000000aa',
    org_id: '00000000-0000-0000-0000-000000000001',
  })),
}));
vi.mock('../src/lib/broadcast.js', () => ({ broadcastToVersion: vi.fn() }));
vi.mock('../src/lib/bin-media.js', () => ({
  hasRangeSupport: () => media.range,
  statBinMedia: vi.fn(async () => ({ total: Buffer.byteLength(media.body), contentType: media.contentType })),
  rangeBinMedia: vi.fn(async (_id: string, _org: string, _v: string, start: number, end: number) => ({
    stream: Readable.from([Buffer.from(media.body).subarray(start, end + 1)]),
    contentType: media.contentType,
    size: end - start + 1,
  })),
  streamBinMedia: vi.fn(async () => ({
    stream: Readable.from([Buffer.from(media.body)]),
    contentType: media.contentType,
    size: Buffer.byteLength(media.body),
  })),
}));

import publicReviewRoutes from '../src/routes/public-review.routes.js';

const MEDIA_URL = `/public/review/${'a'.repeat(48)}/media`;

describe('Bay guest review media headers', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(publicReviewRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    media.contentType = 'video/mp4';
    media.body = '0123456789';
    media.range = false;
  });

  for (const type of ['text/html', 'image/svg+xml', 'application/xml']) {
    it(`serves a ${type} asset as a sandboxed download`, async () => {
      media.contentType = type;
      const res = await app.inject({ method: 'GET', url: MEDIA_URL });
      expect(res.statusCode).toBe(200);
      expect(String(res.headers['content-disposition'])).toMatch(/^attachment/);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(String(res.headers['content-security-policy'])).toContain('sandbox');
      if (type !== 'image/svg+xml') expect(res.headers['content-type']).toBe('application/octet-stream');
    });
  }

  it('plays video inline, including ranged requests', async () => {
    const full = await app.inject({ method: 'GET', url: MEDIA_URL });
    expect(full.statusCode).toBe(200);
    expect(full.headers['content-type']).toBe('video/mp4');
    expect(String(full.headers['content-disposition'])).toMatch(/^inline/);

    media.range = true;
    const part = await app.inject({ method: 'GET', url: MEDIA_URL, headers: { range: 'bytes=0-3' } });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-type']).toBe('video/mp4');
    expect(part.headers['content-range']).toBe('bytes 0-3/10');
    expect(String(part.headers['content-disposition'])).toMatch(/^inline/);
    expect(part.body).toBe('0123');
  });
});
