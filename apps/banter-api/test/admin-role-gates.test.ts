import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Banter org settings, channel groups, @mention user groups and Slack import
// need org admin or owner access (docs/apps/banter/help.md). The routes check
// the org role themselves, next to requireCan, so the rule holds when
// requireCan does not block (a no-op here, as in 'warn' mode) and for browser
// sessions, which carry no API-key scope.

const ORG = 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1';

const { dbCalls } = vi.hoisted(() => ({ dbCalls: { select: 0 } }));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', BANTER_SLACK_IMPORT_MAX_BYTES: 1024 },
}));
vi.mock('../src/db/index.js', () => {
  const chain: any = {};
  for (const m of ['from', 'where', 'orderBy', 'innerJoin', 'leftJoin', 'groupBy']) chain[m] = () => chain;
  chain.limit = async () => [{ org_id: 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1' }];
  chain.then = (res: (v: unknown) => unknown) => Promise.resolve([]).then(res);
  return {
    db: {
      select: () => {
        dbCalls.select += 1;
        return chain;
      },
    },
    connection: { end: vi.fn() },
  };
});
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/services/realtime.js', () => ({ broadcastToOrg: vi.fn() }));
vi.mock('../src/services/audit.js', () => ({ logAudit: vi.fn() }));
vi.mock('../src/services/settings-cache.js', () => ({ invalidateBanterSettingsCache: vi.fn() }));
vi.mock('../src/services/slack-import.service.js', () => ({
  buildPreview: vi.fn(),
  downloadToTempfile: vi.fn(),
  enqueueSlackImport: vi.fn(),
  loadImportRow: vi.fn(),
  publishAbortSignal: vi.fn(),
  slackImportObjectKey: vi.fn(),
  stashUpload: vi.fn(),
  validateMapping: vi.fn(),
}));

import adminRoutes from '../src/routes/admin.routes.js';
import userGroupRoutes from '../src/routes/user-group.routes.js';
import slackImportRoutes from '../src/routes/slack-import.routes.js';

let currentRole = 'member';

describe('Banter admin routes check the org role', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2',
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(adminRoutes);
    await app.register(userGroupRoutes);
    await app.register(slackImportRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  for (const role of ['viewer', 'guest', 'member']) {
    it(`an org ${role} cannot read or change admin settings, user groups or Slack imports`, async () => {
      currentRole = role;
      dbCalls.select = 0;
      const settings = await app.inject({ method: 'GET', url: '/v1/admin/settings' });
      expect(settings.statusCode).toBe(403);
      const patch = await app.inject({ method: 'PATCH', url: '/v1/admin/settings', payload: {} });
      expect(patch.statusCode).toBe(403);
      const group = await app.inject({
        method: 'POST',
        url: '/v1/user-groups',
        payload: { name: 'Engineering', handle: 'engineering' },
      });
      expect(group.statusCode).toBe(403);
      const imports = await app.inject({ method: 'GET', url: '/v1/admin/import/slack/' });
      expect(imports.statusCode).toBe(403);
      expect(dbCalls.select).toBe(0);
    });
  }

  for (const role of ['admin', 'owner']) {
    it(`an org ${role} can read admin settings and the Slack import history`, async () => {
      currentRole = role;
      const settings = await app.inject({ method: 'GET', url: '/v1/admin/settings' });
      expect(settings.statusCode).toBe(200);
      const imports = await app.inject({ method: 'GET', url: '/v1/admin/import/slack/' });
      expect(imports.statusCode).toBe(200);
    });
  }
});
