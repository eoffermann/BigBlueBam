import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createErrorHandler } from '@bigbluebam/logging';

// POST /forms/:slug/submit records attachment descriptors for the worker to
// process. Each descriptor must name a file uploaded to this same form
// through POST /forms/:slug/upload (blank/<org>/<form>/<file>).

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FORM = 'f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f0f0';
const OTHER_FORM = 'f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1';

const { createSubmission } = vi.hoisted(() => ({
  createSubmission: vi.fn(async () => ({ id: 's1' })),
}));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', S3_BUCKET: 'bigbluebam-uploads' } }));
vi.mock('../src/services/form.service.js', () => ({
  getFormBySlug: vi.fn(async () => ({
    id: 'f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f0f0',
    organization_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    name: 'Intake',
    slug: 'intake',
    captcha_enabled: false,
    accept_responses: true,
    requires_login: false,
    allowed_domains: [],
    routing_config: null,
    confirmation_type: 'message',
    confirmation_message: 'Thanks',
    confirmation_redirect_url: null,
  })),
}));
vi.mock('../src/services/submission.service.js', () => ({
  createSubmission: (...a: unknown[]) => createSubmission(...(a as [])),
  markBoltEventsEmitted: vi.fn(async () => undefined),
  markBoltEventEmitError: vi.fn(async () => undefined),
}));
vi.mock('../src/services/routing.service.js', () => ({ processRoutingRules: vi.fn(async () => undefined) }));
vi.mock('../src/lib/form-renderer.js', () => ({ renderFormHtml: vi.fn(() => '') }));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn(async () => undefined) }));
vi.mock('../src/lib/bolt-enrich.js', () => ({
  enrichSubmission: vi.fn(async () => null),
  loadOrg: vi.fn(async () => ({})),
}));
vi.mock('../src/lib/storage.js', () => ({
  uploadFile: vi.fn(async () => undefined),
  buildBlankStorageKey: vi.fn(() => 'blank/x/y/z'),
}));

import publicRoutes from '../src/routes/public.routes.js';

describe('POST /forms/:slug/submit attachment descriptors', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    // The service-wide handler the real server installs (schema errors -> 400).
    app.setErrorHandler(createErrorHandler({ serviceName: 'blank-api-test' }));
    await app.register(publicRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    createSubmission.mockClear();
  });

  const submit = (storage_key: string) =>
    app.inject({
      method: 'POST',
      url: '/forms/intake/submit',
      payload: {
        response_data: { name: 'Mary Ann' },
        email: 'maryann@example.com',
        attachments: [{ filename: 'a.pdf', content_type: 'application/pdf', size: 3, storage_key }],
      },
    });

  it("accepts a file uploaded to this form and records it", async () => {
    const key = `blank/${ORG}/${FORM}/1-a.pdf`;
    const res = await submit(key);
    expect(res.statusCode).toBe(201);
    expect(createSubmission).toHaveBeenCalledOnce();
    const payload = (createSubmission.mock.calls[0] as unknown[])[2] as { attachments: Array<{ storage_key: string }> };
    expect(payload.attachments[0]!.storage_key).toBe(key);
  });

  it('refuses an attachment without the content_type the upload route returned', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/forms/intake/submit',
      payload: {
        response_data: { name: 'Mary Ann' },
        email: 'maryann@example.com',
        attachments: [{ filename: 'a.pdf', size: 3, storage_key: `blank/${ORG}/${FORM}/1-a.pdf` }],
      },
    });
    expect(res.statusCode).toBe(400);
    expect(createSubmission).not.toHaveBeenCalled();
  });

  for (const [label, key] of [
    ['a file uploaded to another form of the same org', `blank/${ORG}/${OTHER_FORM}/1-a.pdf`],
    ["a file from another org's form", `blank/${OTHER_ORG}/${FORM}/1-a.pdf`],
    ['a key outside the Blank prefix', `uploads/${ORG}/1-a.pdf`],
    ['a key with dot segments', `blank/${ORG}/${FORM}/../x.pdf`],
  ] as const) {
    it(`refuses ${label} and records nothing`, async () => {
      const res = await submit(key);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.details[0]).toEqual({ field: 'attachments', issue: 'invalid_storage_key' });
      expect(createSubmission).not.toHaveBeenCalled();
    });
  }
});
