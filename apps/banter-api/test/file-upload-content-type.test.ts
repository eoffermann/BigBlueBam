import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// POST /v1/files/upload refuses document types a browser can run (SVG, HTML,
// XML) and malformed type strings, and stores accepted files
// under the uploader's org. Message attachments may only reference keys from
// that org's uploads.

const ORG = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const OTHER_ORG = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const { puts } = vi.hoisted(() => ({ puts: [] as Array<{ key: string; type: string }> }));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    S3_BUCKET: 'bigbluebam-uploads',
    S3_ENDPOINT: 'http://minio:9000',
    S3_ACCESS_KEY: 'k',
    S3_SECRET_KEY: 's',
    S3_REGION: 'us-east-1',
  },
}));
vi.mock('minio', () => ({
  Client: vi.fn().mockImplementation(() => ({
    bucketExists: vi.fn().mockResolvedValue(true),
    makeBucket: vi.fn(),
    putObject: vi.fn(async (_b: string, key: string, _buf: Buffer, _n: number, meta: Record<string, string>) => {
      puts.push({ key, type: meta['Content-Type']! });
    }),
    presignedPutObject: vi.fn(async () => 'http://minio/presigned'),
  })),
}));
vi.mock('../src/services/settings-cache.js', () => ({
  getBanterSettingsCached: vi.fn(async () => ({ max_file_size_mb: 25 })),
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));

import fileRoutes from '../src/routes/file.routes.js';
import { isOwnBanterUploadKey } from '../src/lib/upload-keys.js';

function multipartBody(filename: string, type: string, content: string) {
  const boundary = '----testboundary';
  const body =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
    `Content-Type: ${type}\r\n\r\n` +
    `${content}\r\n` +
    `--${boundary}--\r\n`;
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

describe('Banter file upload content types', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.decorate('requireCan', () => async () => {});
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = { id: 'u1', org_id: ORG, role: 'member', is_superuser: false };
    });
    // file.routes registers @fastify/multipart itself.
    await app.register(fileRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    puts.length = 0;
  });

  for (const type of ['image/svg+xml', 'image/png, image/png', 'image/svg+xml; charset=utf-8', 'text/html']) {
    it(`refuses a ${type} upload`, async () => {
      const { body, contentType } = multipartBody('x.svg', type, '<svg xmlns="http://www.w3.org/2000/svg"/>');
      const res = await app.inject({
        method: 'POST',
        url: '/v1/files/upload',
        headers: { 'content-type': contentType },
        payload: body,
      });
      expect(res.statusCode).toBe(400);
      expect(puts).toHaveLength(0);
    });

    it(`refuses a ${type} presigned upload`, async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/files/presigned-upload',
        payload: { filename: 'x.svg', content_type: type },
      });
      expect(res.statusCode).toBe(400);
    });
  }

  it('accepts a plain text file and stores it under the uploader org', async () => {
    const { body, contentType } = multipartBody('notes.txt', 'text/plain', 'hello');
    const res = await app.inject({
      method: 'POST',
      url: '/v1/files/upload',
      headers: { 'content-type': contentType },
      payload: body,
    });
    expect(res.statusCode).toBe(201);
    const data = res.json().data as { key: string; url: string };
    expect(data.key.startsWith(`banter/uploads/${ORG}/`)).toBe(true);
    expect(data.url).toBe(`/files/${data.key}`);
    expect(puts).toEqual([{ key: data.key, type: 'text/plain' }]);
    expect(isOwnBanterUploadKey(ORG, data.key)).toBe(true);
  });
});

describe('isOwnBanterUploadKey', () => {
  it("accepts only keys under the org's own upload prefix", () => {
    expect(isOwnBanterUploadKey(ORG, `banter/uploads/${ORG}/abc-x.png`)).toBe(true);
    expect(isOwnBanterUploadKey(ORG, `banter/uploads/${OTHER_ORG}/abc-x.png`)).toBe(false);
    expect(isOwnBanterUploadKey(ORG, 'banter/uploads/abc-x.png')).toBe(false);
    expect(isOwnBanterUploadKey(ORG, `banter/uploads/${ORG}/../../backups/platform/x.dump`)).toBe(false);
    expect(isOwnBanterUploadKey(ORG, `backups/platform/x.dump`)).toBe(false);
  });
});
