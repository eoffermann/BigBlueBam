import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';

// POST /helpdesk/tickets/:id/attachments (portal customers, own tickets)
// accepts images, PDF and common office/text files. Types that a browser can
// run as a document (SVG, HTML, XML) are refused, with or without parameters
// and in any letter case; accepted files are stored under their plain type.

const TICKET = '55555555-5555-4555-8555-555555555555';

const { uploads, inserted } = vi.hoisted(() => ({
  uploads: [] as Array<{ key: string; type: string }>,
  inserted: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', S3_BUCKET: 'bigbluebam-uploads', LOG_LEVEL: 'silent' },
}));
vi.mock('../src/db/index.js', () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [{ id: '55555555-5555-4555-8555-555555555555' }] }) }),
    }),
    insert: () => ({
      values: (v: Record<string, unknown>) => ({
        returning: async () => {
          inserted.push(v);
          return [{ id: 'att-1', ...v }];
        },
      }),
    }),
  },
  connection: { end: vi.fn() },
}));
vi.mock('../src/services/upload.service.js', () => ({
  uploadFile: vi.fn(async (_bucket: string, key: string, _buf: Buffer, type: string) => {
    uploads.push({ key, type });
  }),
  getFileUrl: vi.fn(async () => 'http://minio/presigned'),
  deleteFile: vi.fn(),
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireHelpdeskAuth: async (request: any) => {
    request.helpdeskUser = {
      id: 'portal-customer-1',
      email: 'customer@example.com',
      org_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    };
  },
}));

import attachmentRoutes from '../src/routes/attachments.routes.js';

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

describe('helpdesk ticket attachment content types', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(multipart);
    await app.register(attachmentRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    uploads.length = 0;
    inserted.length = 0;
  });

  const upload = (filename: string, type: string, content: string) => {
    const { body, contentType } = multipartBody(filename, type, content);
    return app.inject({
      method: 'POST',
      url: `/helpdesk/tickets/${TICKET}/attachments`,
      headers: { 'content-type': contentType },
      payload: body,
    });
  };

  for (const type of [
    'image/svg+xml',
    'image/svg+xml; charset=utf-8',
    'IMAGE/SVG+XML',
    'text/html',
    'application/xhtml+xml',
    'text/xml',
    'image/png, image/png',
  ]) {
    it(`refuses a "${type}" attachment and stores nothing`, async () => {
      const res = await upload('x.svg', type, '<svg xmlns="http://www.w3.org/2000/svg"/>');
      expect(res.statusCode).toBe(400);
      expect(uploads).toHaveLength(0);
      expect(inserted).toHaveLength(0);
    });
  }

  it('accepts a text file and records its plain type', async () => {
    const res = await upload('notes.txt', 'Text/Plain; charset=utf-8', 'hello');
    expect(res.statusCode).toBe(201);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.key.startsWith(`helpdesk-attachments/${TICKET}/`)).toBe(true);
    expect(uploads[0]!.type).toBe('text/plain');
    expect(inserted[0]!.content_type).toBe('text/plain');
    expect(res.json().data.content_type).toBe('text/plain');
  });
});
