import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';

// POST /helpdesk/upload (portal customers) accepts images and common office
// documents. Types that a browser can run as a document (SVG, HTML, XML) are
// refused, with or without parameters and in any letter case. Accepted uploads are
// stored under the customer's org so the file route can scope reads.

const ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const { uploads, customerOrg } = vi.hoisted(() => ({
  uploads: [] as Array<{ key: string; type: string }>,
  customerOrg: { value: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' as string | null },
}));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', S3_BUCKET: 'bigbluebam-uploads', LOG_LEVEL: 'silent' },
}));
vi.mock('../src/services/upload.service.js', () => ({
  uploadFile: vi.fn(async (_bucket: string, key: string, _buf: Buffer, type: string) => {
    uploads.push({ key, type });
  }),
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireHelpdeskAuth: async (request: any) => {
    request.helpdeskUser = { id: 'portal-customer-1', email: 'customer@example.com', org_id: customerOrg.value };
  },
}));

import helpdeskUploadRoutes from '../src/routes/upload.routes.js';

function multipartBody(filename: string, type: string, content: string | Buffer) {
  const boundary = '----testboundary';
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${type}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body = Buffer.concat([head, Buffer.isBuffer(content) ? content : Buffer.from(content), tail]);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

// 1x1 transparent PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

describe('helpdesk portal upload content types', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(multipart);
    await app.register(helpdeskUploadRoutes);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    uploads.length = 0;
    customerOrg.value = ORG;
  });

  it('refuses an upload from a customer account that is not linked to an org', async () => {
    customerOrg.value = null;
    const { body, contentType } = multipartBody('shot.png', 'image/png', PNG);
    const res = await app.inject({
      method: 'POST',
      url: '/helpdesk/upload',
      headers: { 'content-type': contentType },
      payload: body,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('ORG_REQUIRED');
    expect(uploads).toHaveLength(0);
  });

  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>';
  for (const type of [
    'image/svg+xml',
    'image/svg+xml; charset=utf-8',
    'IMAGE/SVG+XML',
    'text/html',
    'application/xhtml+xml',
  ]) {
    it(`refuses a "${type}" upload`, async () => {
      const { body, contentType } = multipartBody('x.svg', type, svg);
      const res = await app.inject({
        method: 'POST',
        url: '/helpdesk/upload',
        headers: { 'content-type': contentType },
        payload: body,
      });
      expect(res.statusCode).toBe(400);
      expect(uploads).toHaveLength(0);
    });
  }

  it('accepts a PNG and stores it under the customer org', async () => {
    const { body, contentType } = multipartBody('shot.png', 'image/png', PNG);
    const res = await app.inject({
      method: 'POST',
      url: '/helpdesk/upload',
      headers: { 'content-type': contentType },
      payload: body,
    });
    expect(res.statusCode).toBe(201);
    const data = res.json().data as { url: string; key: string };
    expect(data.key.startsWith(`helpdesk/${ORG}/`)).toBe(true);
    expect(data.url).toBe(`/files/${data.key}`);
    expect(uploads).toEqual([{ key: data.key, type: 'image/png' }]);
  });
});
