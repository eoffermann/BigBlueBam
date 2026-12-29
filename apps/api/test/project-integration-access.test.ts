import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

// Project webhooks, imports and the Slack / GitHub integrations act on the
// project named in the URL. These tests run with requireCan as a no-op
// (BBB_PERMISSIONS_ENFORCE=off), so the route-level project checks must
// hold on their own:
//   - a project in another org is never reachable (404);
//   - webhooks and imports need membership in the project;
//   - the integrations need an org owner/admin or a project admin.

const { fakeDb, dbState } = vi.hoisted(() => {
  const dbState = {
    projectOrg: null as string | null,
    membershipRole: null as string | null,
    projectsTable: null as unknown,
    membershipsTable: null as unknown,
  };
  const rowsFor = (table: unknown): unknown[] => {
    if (table === dbState.projectsTable) return dbState.projectOrg ? [{ org_id: dbState.projectOrg }] : [];
    if (table === dbState.membershipsTable) {
      return dbState.membershipRole ? [{ user_id: 'u', role: dbState.membershipRole }] : [];
    }
    return [];
  };
  const fakeDb = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({ limit: async () => rowsFor(table) }),
      }),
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

  it('webhooks and imports need membership in the project', async () => {
    dbState.projectOrg = ORG_A;
    for (const [method, url] of MEMBER_ROUTES) {
      expect((await call(method, url, 'member')).statusCode, `${method} ${url}`).toBe(404);
    }
    // A project member passes the check and reaches body validation.
    dbState.membershipRole = 'member';
    for (const [method, url] of MEMBER_ROUTES) {
      expect((await call(method, url, 'member')).statusCode, `${method} ${url}`).toBe(400);
    }
  });
});
