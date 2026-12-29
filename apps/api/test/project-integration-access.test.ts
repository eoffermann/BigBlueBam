import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

// Project webhooks, imports and the Slack / GitHub integrations act on the
// project named in the URL. These tests run with requireCan as a no-op
// (BBB_PERMISSIONS_ENFORCE=off), so the route-level project checks must
// hold on their own:
//   - a project in another org is never reachable (404);
//   - imports need membership in the project, and creating a webhook needs
//     the project admin role;
//   - the integrations need an org owner/admin or a project admin.

const { fakeDb, dbState } = vi.hoisted(() => {
  const dbState = {
    projectOrg: null as string | null,
    membershipRole: null as string | null,
    projectsTable: null as unknown,
    membershipsTable: null as unknown,
    slackTable: null as unknown,
    slackRow: null as Record<string, unknown> | null,
    lastSet: null as Record<string, unknown> | null,
  };
  const rowsFor = (table: unknown): unknown[] => {
    if (table === dbState.projectsTable) return dbState.projectOrg ? [{ org_id: dbState.projectOrg }] : [];
    if (table === dbState.membershipsTable) {
      return dbState.membershipRole ? [{ user_id: 'u', role: dbState.membershipRole }] : [];
    }
    if (table === dbState.slackTable) return dbState.slackRow ? [dbState.slackRow] : [];
    return [];
  };
  const fakeDb = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({ limit: async () => rowsFor(table) }),
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        dbState.lastSet = values;
        return {
          where: () => ({ returning: async () => [{ ...(dbState.slackRow ?? {}), ...values }] }),
        };
      },
    }),
  };
  return { fakeDb, dbState };
});

vi.mock('../src/env.js', () => ({
  env: {
    SESSION_TTL_SECONDS: 604800,
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    NODE_ENV: 'test',
    PORT: 4000,
    HOST: '0.0.0.0',
    SESSION_SECRET: 'a'.repeat(32),
    REDIS_URL: 'redis://localhost:6379',
    CORS_ORIGIN: 'http://localhost:3000',
    LOG_LEVEL: 'silent',
    RATE_LIMIT_MAX: 100,
    RATE_LIMIT_WINDOW_MS: 60000,
    UPLOAD_MAX_FILE_SIZE: 10485760,
    UPLOAD_ALLOWED_TYPES: 'image/*',
    COOKIE_SECURE: false,
  },
}));
vi.mock('../src/db/index.js', () => ({ db: fakeDb, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/services/import.service.js', () => ({
  findOrCreatePhase: vi.fn(),
  findOrCreateLabel: vi.fn(),
  findUserByEmail: vi.fn(),
  getDefaultPhase: vi.fn(),
  normalizePriority: vi.fn(),
  runImport: vi.fn(),
  previewImport: vi.fn(),
  ImportError: class ImportError extends Error {},
}));

import { projects } from '../src/db/schema/projects.js';
import { projectMemberships } from '../src/db/schema/project-memberships.js';
import { slackIntegrations } from '../src/db/schema/slack-integrations.js';
import slackIntegrationRoutes from '../src/routes/slack-integration.routes.js';
import githubIntegrationRoutes from '../src/routes/github-integration.routes.js';
import webhookRoutes from '../src/routes/webhook.routes.js';
import importRoutes from '../src/routes/import.routes.js';

const ORG_A = 'org-a';
const ORG_B = 'org-b';
const PROJECT = '00000000-0000-4000-8000-0000000000c1';

type Caller = { orgRole: 'owner' | 'admin' | 'member' | 'viewer' };

let app: FastifyInstance;

beforeAll(async () => {
  dbState.projectsTable = projects;
  dbState.membershipsTable = projectMemberships;
  dbState.slackTable = slackIntegrations;
  app = Fastify({ logger: false });
  app.decorateRequest('user', null);
  // Production default posture: requireCan never blocks.
  app.decorate('requireCan', () => async () => {});
  app.addHook('preHandler', async (req) => {
    const role = req.headers['x-org-role'] as Caller['orgRole'] | undefined;
    if (role) {
      (req as unknown as { user: unknown }).user = {
        id: 'user-1',
        org_id: ORG_A,
        active_org_id: ORG_A,
        role,
        is_superuser: false,
      };
    }
  });
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: { code: 'VALIDATION_ERROR' } });
    return reply.status(500).send({ error: { code: 'INTERNAL', message: err.message } });
  });
  await app.register(slackIntegrationRoutes);
  await app.register(githubIntegrationRoutes);
  await app.register(webhookRoutes);
  await app.register(importRoutes);
  await app.ready();
});
afterAll(() => app.close());

beforeEach(() => {
  dbState.projectOrg = null;
  dbState.membershipRole = null;
  dbState.slackRow = null;
  dbState.lastSet = null;
});

const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, orgRole: Caller['orgRole']) =>
  app.inject({ method, url, headers: { 'x-org-role': orgRole }, payload: method === 'GET' || method === 'DELETE' ? undefined : {} });

const INTEGRATION_ROUTES: ['GET' | 'POST' | 'PUT' | 'DELETE', string][] = [
  ['GET', `/projects/${PROJECT}/slack-integration`],
  ['PUT', `/projects/${PROJECT}/slack-integration`],
  ['POST', `/projects/${PROJECT}/slack-integration/test`],
  ['DELETE', `/projects/${PROJECT}/slack-integration`],
  ['GET', `/projects/${PROJECT}/github-integration`],
  ['PUT', `/projects/${PROJECT}/github-integration`],
  ['DELETE', `/projects/${PROJECT}/github-integration`],
];

const MEMBER_ROUTES: ['POST', string][] = [
  ['POST', `/projects/${PROJECT}/webhooks`],
  ['POST', `/projects/${PROJECT}/import/trello`],
  ['POST', `/projects/${PROJECT}/import/jira`],
  ['POST', `/projects/${PROJECT}/import/github`],
];

describe('a project in another org', () => {
  for (const [method, url] of [...INTEGRATION_ROUTES, ...MEMBER_ROUTES]) {
    it(`${method} ${url.replace(PROJECT, ':id')} is not found for a member or an admin of a different org`, async () => {
      dbState.projectOrg = ORG_B;
      dbState.membershipRole = 'admin';
      expect((await call(method, url, 'member')).statusCode).toBe(404);
      expect((await call(method, url, 'admin')).statusCode).toBe(404);
      expect((await call(method, url, 'owner')).statusCode).toBe(404);
    });
  }
});

describe('a project in the caller\'s org', () => {
  it('integrations refuse a project member without the admin role', async () => {
    dbState.projectOrg = ORG_A;
    dbState.membershipRole = 'member';
    for (const [method, url] of INTEGRATION_ROUTES) {
      const res = await call(method, url, 'member');
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }
  });

  it('integrations are not found for an org member outside the project', async () => {
    dbState.projectOrg = ORG_A;
    for (const [method, url] of INTEGRATION_ROUTES) {
      expect((await call(method, url, 'member')).statusCode, `${method} ${url}`).toBe(404);
    }
  });

  it('a project admin and an org admin can read the integrations', async () => {
    dbState.projectOrg = ORG_A;
    dbState.membershipRole = 'admin';
    for (const url of [`/projects/${PROJECT}/slack-integration`, `/projects/${PROJECT}/github-integration`]) {
      const res = await call('GET', url, 'member');
      expect(res.statusCode, url).toBe(200);
      expect(res.json()).toEqual({ data: null });
    }
    dbState.membershipRole = null;
    for (const url of [`/projects/${PROJECT}/slack-integration`, `/projects/${PROJECT}/github-integration`]) {
      expect((await call('GET', url, 'admin')).statusCode, url).toBe(200);
      expect((await call('GET', url, 'owner')).statusCode, url).toBe(200);
    }
  });

  it('imports need membership in the project; creating a webhook needs the project admin role', async () => {
    const WEBHOOK_ROUTE = `/projects/${PROJECT}/webhooks`;
    dbState.projectOrg = ORG_A;
    for (const [method, url] of MEMBER_ROUTES) {
      expect((await call(method, url, 'member')).statusCode, `${method} ${url}`).toBe(404);
    }
    // A project member passes the import check and reaches body validation,
    // but may not create a webhook.
    dbState.membershipRole = 'member';
    for (const [method, url] of MEMBER_ROUTES) {
      const expected = url === WEBHOOK_ROUTE ? 403 : 400;
      expect((await call(method, url, 'member')).statusCode, `${method} ${url}`).toBe(expected);
    }
    // A project admin reaches body validation on the webhook route.
    dbState.membershipRole = 'admin';
    expect((await call('POST', WEBHOOK_ROUTE, 'member')).statusCode).toBe(400);
  });
});

describe('the Slack webhook URL and token are write-only', () => {
  const WEBHOOK = 'https://hooks.slack.com/services/T000/B000/abcdefWXYZ';
  const TOKEN = 'slash-token-value';
  const url = `/projects/${PROJECT}/slack-integration`;

  beforeEach(() => {
    dbState.projectOrg = ORG_A;
    dbState.membershipRole = 'admin';
    dbState.slackRow = {
      id: 'slack-1',
      project_id: PROJECT,
      webhook_url: WEBHOOK,
      slash_command_token: TOKEN,
      notify_on_task_created: true,
      notify_on_task_completed: true,
      notify_on_sprint_started: true,
      notify_on_sprint_completed: true,
      enabled: true,
    };
  });

  it('GET returns a hint of the URL and whether a token is set, not the values', async () => {
    const res = await call('GET', url, 'member');
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(WEBHOOK);
    expect(res.body).not.toContain(TOKEN);
    const data = res.json().data;
    expect(data).not.toHaveProperty('webhook_url');
    expect(data).not.toHaveProperty('slash_command_token');
    expect(data.webhook_url_hint).toBe('https://hooks.slack.com/...WXYZ');
    expect(data.has_webhook_url).toBe(true);
    expect(data.has_slash_command_token).toBe(true);
  });

  it('PUT without the URL or token keeps both and does not echo them', async () => {
    const res = await app.inject({
      method: 'PUT',
      url,
      headers: { 'x-org-role': 'member' },
      payload: { enabled: false },
    });
    expect(res.statusCode).toBe(200);
    expect(dbState.lastSet).not.toHaveProperty('webhook_url');
    expect(dbState.lastSet).not.toHaveProperty('slash_command_token');
    expect(dbState.lastSet).toMatchObject({ enabled: false });
    expect(res.body).not.toContain(WEBHOOK);
    expect(res.body).not.toContain(TOKEN);
  });

  it('PUT with null clears the token', async () => {
    await app.inject({ method: 'PUT', url, headers: { 'x-org-role': 'member' }, payload: { slash_command_token: null } });
    expect(dbState.lastSet).toMatchObject({ slash_command_token: null });
  });

  it('connecting Slack for the first time still needs a webhook URL', async () => {
    dbState.slackRow = null;
    const res = await app.inject({ method: 'PUT', url, headers: { 'x-org-role': 'member' }, payload: { enabled: true } });
    expect(res.statusCode).toBe(400);
  });
});
