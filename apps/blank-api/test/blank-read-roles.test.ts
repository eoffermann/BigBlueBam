import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';

// Blank read routes enforce the read permission the catalog defines for
// them, so the built-in role defaults decide who reads forms, respondents'
// submissions, uploaded files, the CSV export and analytics (Owner, Admin,
// Member, Viewer; not Guest). Public forms stay public: they are served by
// public.routes.ts, which is not part of this check.
//
// Each case runs with the permissions plugin in 'on' mode and in 'warn'
// mode. In 'on' the mocked resolver answers from the role defaults the
// grant migrations seed for each id. In 'warn' requireCan never refuses,
// so the same results hold only because each read also carries an
// org-role gate.

const ORG = 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1';
const CALLER = 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2';
const FORM = 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3';
const SUBMISSION = 'c4c4c4c4-c4c4-4c4c-8c4c-c4c4c4c4c4c4';

const RANK = ['guest', 'viewer', 'member', 'admin', 'owner'] as const;
type Role = (typeof RANK)[number];
const MODES = ['on', 'warn'] as const;

const DEFAULTS: Record<string, Role> = {
  'blank.form.list': 'viewer',
  'blank.form.get': 'viewer',
  'blank.form_embed_code.get': 'viewer',
  'blank.form_submission.get': 'viewer',
  'blank.submission.get': 'viewer',
  'blank.submission_file.get': 'viewer',
  'blank.form_analytic.get': 'viewer',
};

const { svc } = vi.hoisted(() => {
  const submission = {
    id: 'c4c4c4c4-c4c4-4c4c-8c4c-c4c4c4c4c4c4',
    form_id: 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3',
    respondent_email: 'castaway@example.com',
    processed_files: {
      files: [{ storage_key: 'k', filename: 'a.txt', content_type: 'text/plain' }],
    },
  };
  return {
    svc: {
      listForms: vi.fn(async () => [{ id: 'f' }]),
      getForm: vi.fn(async () => ({ id: 'f' })),
      getEmbedCode: vi.fn(async () => ({ html: '<iframe></iframe>' })),
      listSubmissions: vi.fn(async () => ({ data: [submission], next_cursor: null, has_more: false })),
      getSubmission: vi.fn(async () => submission),
      exportSubmissions: vi.fn(async () => 'email\ncastaway@example.com\n'),
      getFormAnalytics: vi.fn(async () => ({ total: 1 })),
      getFileStream: vi.fn(async () => ({ stream: 'hello', contentType: 'text/plain', size: 5 })),
    },
  };
});

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));
vi.mock('../src/lib/bolt-enrich.js', () => ({
  enrichForm: vi.fn(async () => null),
  loadActor: vi.fn(async () => null),
  loadOrg: vi.fn(async () => null),
}));
vi.mock('../src/services/form.service.js', () => ({
  listForms: svc.listForms,
  getForm: svc.getForm,
  getEmbedCode: svc.getEmbedCode,
}));
vi.mock('../src/services/submission.service.js', () => ({
  listSubmissions: svc.listSubmissions,
  getSubmission: svc.getSubmission,
  exportSubmissions: svc.exportSubmissions,
  getFormAnalytics: svc.getFormAnalytics,
  deleteSubmission: vi.fn(),
}));
vi.mock('../src/lib/storage.js', () => ({ getFileStream: svc.getFileStream }));
vi.mock('../src/lib/upload-keys.js', () => ({ isBlankUploadKey: () => true }));

import formRoutes from '../src/routes/forms.routes.js';
import submissionRoutes from '../src/routes/submissions.routes.js';

let currentRole: Role = 'viewer';
const asked: string[] = [];

const steps: Array<{ url: string; permission: string; fn: ReturnType<typeof vi.fn> }> = [
  { url: '/forms', permission: 'blank.form.list', fn: svc.listForms },
  { url: `/forms/${FORM}`, permission: 'blank.form.get', fn: svc.getForm },
  { url: `/forms/${FORM}/embed-code`, permission: 'blank.form_embed_code.get', fn: svc.getEmbedCode },
  { url: `/forms/${FORM}/submissions`, permission: 'blank.form_submission.get', fn: svc.listSubmissions },
  { url: `/forms/${FORM}/submissions/export`, permission: 'blank.form_submission.get', fn: svc.exportSubmissions },
  { url: `/forms/${FORM}/analytics`, permission: 'blank.form_analytic.get', fn: svc.getFormAnalytics },
  { url: `/submissions/${SUBMISSION}`, permission: 'blank.submission.get', fn: svc.getSubmission },
  { url: `/submissions/${SUBMISSION}/files/0`, permission: 'blank.submission_file.get', fn: svc.getFileStream },
];

const realFetch = globalThis.fetch;

function resolverFetch() {
  return vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { permission_id?: string };
    const id = body.permission_id ?? '';
    asked.push(id);
    const min = DEFAULTS[id];
    const allow = min !== undefined && RANK.indexOf(currentRole) >= RANK.indexOf(min);
    return new Response(JSON.stringify({ data: { decision: allow ? 'allow' : 'deny' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

for (const mode of MODES) {
  describe(`Blank read routes enforce the read permission (${mode} mode)`, () => {
    let app: FastifyInstance;

    beforeAll(async () => {
      globalThis.fetch = resolverFetch();

      app = Fastify({ logger: false });
      app.decorateRequest('user', null);
      app.addHook('preHandler', async (req) => {
        (req as unknown as { user: unknown }).user = {
          id: CALLER,
          org_id: ORG,
          active_org_id: ORG,
          role: currentRole,
          is_superuser: false,
          api_key_scope: null,
        };
      });
      await app.register(httpPermissionsPlugin, {
        mode,
        apiInternalUrl: 'http://api:4000',
        internalSecret: 'x'.repeat(32),
        selfCheck: false,
        getCaller: (r) => ({
          user_id: (r as unknown as { user: { id: string } }).user?.id ?? null,
          org_id: ORG,
        }),
      });
      await app.register(formRoutes);
      await app.register(submissionRoutes);
      await app.ready();
    });
    afterAll(async () => {
      globalThis.fetch = realFetch;
      await app.close();
    });
    beforeEach(() => {
      vi.clearAllMocks();
      asked.length = 0;
    });

    for (const step of steps) {
      const label = `GET ${step.url.replace(FORM, ':id').replace(SUBMISSION, ':id')}`;
      const min = DEFAULTS[step.permission]!;
      for (const role of RANK) {
        const allowed = RANK.indexOf(role) >= RANK.indexOf(min);
        it(`${label} by an org ${role} is ${allowed ? 'allowed' : 'refused'}`, async () => {
          currentRole = role;
          const res = await app.inject({ method: 'GET', url: step.url });
          if (allowed) {
            expect(asked).toContain(step.permission);
            expect(res.statusCode).toBe(200);
            expect(step.fn).toHaveBeenCalled();
          } else {
            expect(res.statusCode).toBe(403);
            expect(step.fn).not.toHaveBeenCalled();
            expect(res.body).not.toContain('castaway@example.com');
          }
        });
      }
    }
  });
}
