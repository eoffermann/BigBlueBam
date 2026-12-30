// Project-scoped routes (/projects/:id/*) act only for callers who can access
// that project: the project belongs to the caller's active org and the caller
// holds a project membership. Project settings and integrations additionally
// need the project admin role. Slack integration reads never return the
// stored webhook URL, slash-command token or signing secret.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/route-table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/route-table-mock-db.js');
  return { env: m.testEnv };
});

import { calls, resetMockDb, setRows } from './helpers/route-table-mock-db.js';
import { PROJECT_ACCESS_GUARD } from '../src/middleware/authorize.js';

const ORG = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const OTHER_ORG = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const PROJECT = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c';
const TEMPLATE = '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d';
const PHASE = '0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e';
const CALLER = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
const WEBHOOK = '1f1f1f1f-1f1f-4f1f-8f1f-1f1f1f1f1f1f';

const STORED_WEBHOOK = 'https://hooks.slack.com/services/T000/B000/storedwebhookvalue9876';
const STORED_SLASH_TOKEN = 'stored-slash-command-token-value';
const STORED_SIGNING_SECRET = 'stored-signing-secret-value';
const PHASE_NAME = 'Confidential Phase Name';

type Caller = {
  id: string;
  org_id: string;
  active_org_id: string;
  role: string;
  is_superuser: boolean;
  api_key_scope: string | null;
  display_name: string;
};

function caller(overrides: Partial<Caller> = {}): Caller {
  return {
    id: CALLER,
    org_id: ORG,
    active_org_id: ORG,
    role: 'owner',
    is_superuser: false,
    api_key_scope: null,
    display_name: 'Caller',
    ...overrides,
  };
}

const ROUTE_MODULES = [
  '../src/routes/project.routes.js',
  '../src/routes/phase.routes.js',
  '../src/routes/sprint.routes.js',
  '../src/routes/task.routes.js',
  '../src/routes/label.routes.js',
  '../src/routes/epic.routes.js',
  '../src/routes/custom-field.routes.js',
  '../src/routes/webhook.routes.js',
  '../src/routes/import.routes.js',
  '../src/routes/template.routes.js',
  '../src/routes/view.routes.js',
  '../src/routes/slack-integration.routes.js',
  '../src/routes/github-integration.routes.js',
];

function decorate(app: FastifyInstance, user: Caller) {
  app.decorate('requireCan', () => async () => undefined);
  app.decorate('redis', {
    get: vi.fn(async () => null),
    set: vi.fn(async () => 'OK'),
    setex: vi.fn(async () => 'OK'),
    del: vi.fn(async () => 0),
    publish: vi.fn(async () => 0),
  });
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req) => {
    (req as unknown as { user: Caller }).user = user;
  });
}

async function buildApp(user: Caller): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  decorate(app, user);
  for (const path of ROUTE_MODULES) {
    const mod = await import(path);
    await app.register(mod.default);
  }
  await app.ready();
  return app;
}

function seedProject(projectOrg: string, membershipRole: string | null) {
  setRows('projects', [
    { id: PROJECT, org_id: projectOrg, name: 'Payroll', task_id_prefix: 'PAY', task_id_sequence: 1 },
  ]);
  setRows('project_memberships', membershipRole ? [{ user_id: CALLER, role: membershipRole }] : []);
  setRows('phases', [{ id: PHASE, project_id: PROJECT, name: PHASE_NAME, position: 0 }]);
  setRows('slack_integrations', [
    {
      id: 'slack-1',
      project_id: PROJECT,
      webhook_url: STORED_WEBHOOK,
      slash_command_token: STORED_SLASH_TOKEN,
      signing_secret: STORED_SIGNING_SECRET,
      notify_on_task_created: true,
      notify_on_task_completed: true,
      notify_on_sprint_started: true,
      notify_on_sprint_completed: true,
      enabled: true,
    },
  ]);
}

const P = `/projects/${PROJECT}`;

// Every /projects/:id route, with a plausible body. A caller without access
// is refused before the body is read.
const PROJECT_ROUTES: Array<[method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: unknown]> = [
  ['GET', P],
  ['PATCH', P, { name: 'Renamed' }],
  ['DELETE', P],
  ['GET', `${P}/members`],
  ['POST', `${P}/members`, { user_id: CALLER, role: 'admin' }],
  ['POST', `${P}/tasks`, { title: 'New task', phase_id: PHASE }],
  ['POST', `${P}/phases`, { name: 'New phase', position: 0 }],
  ['POST', `${P}/phases/reorder`, { phase_ids: [] }],
  ['POST', `${P}/sprints`, { name: 'Sprint 9', start_date: '2026-01-01', end_date: '2026-01-14' }],
  ['POST', `${P}/labels`, { name: 'urgent', color: '#ff0000' }],
  ['POST', `${P}/epics`, { name: 'Epic' }],
  ['POST', `${P}/custom-fields`, { name: 'Cost', field_type: 'number' }],
  ['POST', `${P}/views`, { name: 'Mine', view_type: 'board', config: {} }],
  ['POST', `${P}/task-templates`, { name: 'Template' }],
  ['POST', `${P}/task-templates/${TEMPLATE}/apply`, {}],
  ['POST', `${P}/webhooks`, { url: 'https://receiver.example/hook', events: ['task.created'], secret: 'x'.repeat(16) }],
  ['POST', `${P}/import/trello`, { cards: [] }],
  ['POST', `${P}/import/jira`, { issues: [] }],
  ['POST', `${P}/import/github`, { url: 'https://github.com/o/r' }],
  ['GET', `${P}/github-integration`],
  ['PUT', `${P}/github-integration`, { repo_owner: 'o', repo_name: 'r', regenerate_secret: true }],
  ['DELETE', `${P}/github-integration`],
  ['GET', `${P}/slack-integration`],
  ['PUT', `${P}/slack-integration`, { webhook_url: 'https://receiver.example/hook' }],
  ['POST', `${P}/slack-integration/test`, {}],
  ['DELETE', `${P}/slack-integration`],
];

function writeCalls() {
  return calls.filter((c) => c.op === 'insert' || c.op === 'update' || c.op === 'delete');
}

beforeEach(() => {
  resetMockDb();
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200 })));
});

for (const [label, projectOrg] of [
  ['a project in another org', OTHER_ORG],
  ['a project in the caller org that the caller is not a member of', ORG],
] as const) {
  describe(`caller without access to ${label}`, () => {
    for (const [method, url, body] of PROJECT_ROUTES) {
      it(`${method} ${url.replace(PROJECT, ':id')} is refused with 404 and changes nothing`, async () => {
        seedProject(projectOrg, null);
        // Org owners and admins manage a project's Slack and GitHub
        // integrations without a project membership (see 'org admin'
        // below), so the integration routes are checked with an org member.
        const sameOrgIntegration = projectOrg === ORG && /integration/.test(url);
        const app = await buildApp(sameOrgIntegration ? caller({ role: 'member' }) : caller());
        const res = await app.inject({ method, url, payload: body as object | undefined });
        expect(res.statusCode).toBe(404);
        expect(writeCalls()).toHaveLength(0);
        expect(res.body).not.toContain(PHASE_NAME);
        expect(res.body).not.toContain(STORED_WEBHOOK);
        expect(res.body).not.toContain(STORED_SLASH_TOKEN);
        expect(res.body).not.toContain(STORED_SIGNING_SECRET);
        await app.close();
      });
    }
  });
}

describe('project member without the admin role', () => {
  // Integration config, reads included, is for org and project admins.
  const adminOnly = PROJECT_ROUTES.filter(
    ([method, u]) =>
      /integration/.test(u) ||
      (method !== 'GET' && (u === P || u === `${P}/members` || u === `${P}/webhooks`)),
  );
  for (const [method, url, body] of adminOnly) {
    it(`${method} ${url.replace(PROJECT, ':id')} needs project admin (403, nothing written)`, async () => {
      seedProject(ORG, 'member');
      const app = await buildApp(caller({ role: 'member' }));
      const res = await app.inject({ method, url, payload: body as object | undefined });
      expect(res.statusCode).toBe(403);
      expect(writeCalls()).toHaveLength(0);
      expect(res.body).not.toContain(STORED_WEBHOOK);
      await app.close();
    });
  }

  for (const [method, payload] of [
    ['PATCH', { url: 'https://receiver.example/other' }],
    ['DELETE', undefined],
  ] as const) {
    it(`${method} /webhooks/:id needs project admin (403, nothing written)`, async () => {
      seedProject(ORG, 'member');
      setRows('webhooks', [{ id: WEBHOOK, project_id: PROJECT, url: 'https://receiver.example/hook' }]);
      const app = await buildApp(caller({ role: 'member' }));
      const res = await app.inject({ method, url: `/webhooks/${WEBHOOK}`, payload });
      expect(res.statusCode).toBe(403);
      expect(writeCalls()).toHaveLength(0);
      await app.close();
    });
  }

  it('can still list the project webhooks', async () => {
    seedProject(ORG, 'member');
    const app = await buildApp(caller({ role: 'member' }));
    const res = await app.inject({ method: 'GET', url: `${P}/webhooks` });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('cannot create a phase (project configuration needs the project admin role)', async () => {
    seedProject(ORG, 'member');
    const app = await buildApp(caller({ role: 'member' }));
    const res = await app.inject({
      method: 'POST',
      url: `${P}/phases`,
      payload: { name: 'Review', position: 1 },
    });
    expect(res.statusCode).toBe(403);
    expect(calls.some((c) => c.op === 'insert' && c.table === 'phases')).toBe(false);
    await app.close();
  });

  it('a project admin creates a phase', async () => {
    seedProject(ORG, 'admin');
    const app = await buildApp(caller({ role: 'member' }));
    const res = await app.inject({
      method: 'POST',
      url: `${P}/phases`,
      payload: { name: 'Review', position: 1 },
    });
    expect(res.statusCode).toBe(201);
    expect(calls.some((c) => c.op === 'insert' && c.table === 'phases')).toBe(true);
    await app.close();
  });

  it('a project admin reads the phase list through reorder', async () => {
    seedProject(ORG, 'admin');
    const app = await buildApp(caller({ role: 'member' }));
    const res = await app.inject({ method: 'POST', url: `${P}/phases/reorder`, payload: { phase_ids: [PHASE] } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(PHASE_NAME);
    await app.close();
  });

});

describe('org admin without a project membership', () => {
  for (const role of ['owner', 'admin']) {
    it(`an org ${role} reads the Slack integration with the stored values masked`, async () => {
      seedProject(ORG, null);
      const app = await buildApp(caller({ role }));
      const res = await app.inject({ method: 'GET', url: `${P}/slack-integration` });
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain(STORED_WEBHOOK);
      expect(res.body).not.toContain(STORED_SLASH_TOKEN);
      expect(res.body).not.toContain(STORED_SIGNING_SECRET);
      expect(res.json().data.has_webhook_url).toBe(true);
      await app.close();
    });
  }
});

describe('project admin who is an org member', () => {
  it('reads the Slack integration with the stored values masked', async () => {
    seedProject(ORG, 'admin');
    const app = await buildApp(caller({ role: 'member' }));
    const res = await app.inject({ method: 'GET', url: `${P}/slack-integration` });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(STORED_WEBHOOK);
    expect(res.body).not.toContain(STORED_SLASH_TOKEN);
    expect(res.body).not.toContain(STORED_SIGNING_SECRET);
    const data = res.json().data;
    expect(data.has_webhook_url).toBe(true);
    expect(data.has_slash_command_token).toBe(true);
    expect(data.has_signing_secret).toBe(true);
    expect(data.webhook_url_hint).toMatch(/^https:\/\/hooks\.slack\.com\/.*9876$/);
    await app.close();
  });
});

describe('project admin', () => {
  it('connects Slack and the response does not echo the stored secrets', async () => {
    seedProject(ORG, 'admin');
    setRows('slack_integrations', []);
    const app = await buildApp(caller());
    const res = await app.inject({
      method: 'PUT',
      url: `${P}/slack-integration`,
      payload: {
        webhook_url: 'https://hooks.slack.com/services/T1/B1/newvalue1234',
        slash_command_token: 'new-token-value',
        signing_secret: 'new-signing-secret',
      },
    });
    expect(res.statusCode).toBe(201);
    const insert = calls.find((c) => c.op === 'insert' && c.table === 'slack_integrations');
    expect(insert?.values).toMatchObject({
      project_id: PROJECT,
      webhook_url: 'https://hooks.slack.com/services/T1/B1/newvalue1234',
      slash_command_token: 'new-token-value',
      signing_secret: 'new-signing-secret',
    });
    expect(res.body).not.toContain('newvalue1234/');
    expect(res.body).not.toContain('new-token-value');
    expect(res.body).not.toContain('new-signing-secret');
    expect(res.json().data).toMatchObject({ has_webhook_url: true, has_slash_command_token: true, has_signing_secret: true });
    await app.close();
  });

  it('updates notification flags without resending the stored webhook URL or token', async () => {
    seedProject(ORG, 'admin');
    const app = await buildApp(caller());
    const res = await app.inject({
      method: 'PUT',
      url: `${P}/slack-integration`,
      payload: { notify_on_task_created: false },
    });
    expect(res.statusCode).toBe(200);
    const update = calls.find((c) => c.op === 'update' && c.table === 'slack_integrations');
    expect(update?.set).toMatchObject({ notify_on_task_created: false });
    expect(update?.set).not.toHaveProperty('webhook_url');
    expect(update?.set).not.toHaveProperty('slash_command_token');
    expect(update?.set).not.toHaveProperty('signing_secret');
    expect(res.body).not.toContain(STORED_SLASH_TOKEN);
    await app.close();
  });

  it('a first-time connect without a webhook URL is a validation error', async () => {
    seedProject(ORG, 'admin');
    setRows('slack_integrations', []);
    const app = await buildApp(caller());
    const res = await app.inject({ method: 'PUT', url: `${P}/slack-integration`, payload: {} });
    expect(res.statusCode).toBe(400);
    expect(writeCalls()).toHaveLength(0);
    await app.close();
  });

  it('can add and remove a project webhook', async () => {
    seedProject(ORG, 'admin');
    setRows('webhooks', [{ id: WEBHOOK, project_id: PROJECT, url: 'https://receiver.example/hook' }]);
    const app = await buildApp(caller());
    const created = await app.inject({
      method: 'POST',
      url: `${P}/webhooks`,
      payload: { url: 'https://receiver.example/hook', events: ['task.created'], secret: 'x'.repeat(16) },
    });
    expect(created.statusCode).toBe(201);
    const removed = await app.inject({ method: 'DELETE', url: `/webhooks/${WEBHOOK}` });
    expect(removed.statusCode).toBe(200);
    await app.close();
  });

  it('can add a member to its own project', async () => {
    seedProject(ORG, 'admin');
    setRows('users', [{ id: CALLER, org_id: ORG }]);
    // The person being added belongs to the project's org.
    setRows('organization_memberships', [{ id: 'membership-of-new-member' }]);
    const app = await buildApp(caller());
    const res = await app.inject({
      method: 'POST',
      url: `${P}/members`,
      payload: { user_id: '1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a', role: 'member' },
    });
    expect(res.statusCode).toBe(201);
    expect(calls.some((c) => c.op === 'insert' && c.table === 'project_memberships')).toBe(true);
    await app.close();
  });
});

describe('SuperUser', () => {
  it('passes the project guard without a membership row', async () => {
    seedProject(OTHER_ORG, null);
    const app = await buildApp(caller({ is_superuser: true }));
    const res = await app.inject({ method: 'POST', url: `${P}/phases/reorder`, payload: { phase_ids: [] } });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});

describe('permission scope for project routes', () => {
  it('uses :id as the project on /projects/:id routes', async () => {
    const { loadScopeFromRequest } = await import('../src/plugins/permissions.js');
    const scope = loadScopeFromRequest({
      user: { active_org_id: ORG },
      params: { id: PROJECT },
      routeOptions: { url: '/projects/:id/slack-integration' },
    } as never);
    expect(scope).toEqual({ org_id: ORG, project_id: PROJECT });
  });

  it('does not treat :id on other routes as a project', async () => {
    const { loadScopeFromRequest } = await import('../src/plugins/permissions.js');
    const scope = loadScopeFromRequest({
      user: { active_org_id: ORG },
      params: { id: PHASE },
      routeOptions: { url: '/phases/:id' },
    } as never);
    expect(scope).toEqual({ org_id: ORG, project_id: null });
  });
});

describe('one project access rule', () => {
  // The rule (project in the caller's active org plus a membership row) is
  // written once, in resolveProjectRole(). The entity guard, the websocket
  // project room join and the task/comment routes that learn the project id
  // from a looked-up row all call it instead of repeating the queries.
  it('only resolveProjectRole looks up a caller membership row for an access decision', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const src = join(here, '..', 'src');
    const read = (p: string) => readFileSync(join(src, p), 'utf8');
    const count = (text: string, needle: string) => text.split(needle).length - 1;

    expect(count(read('middleware/authorize.ts'), 'eq(projectMemberships.user_id')).toBe(1);
    for (const file of ['plugins/websocket.ts', 'routes/task.routes.ts', 'routes/comment.routes.ts']) {
      const text = read(file);
      expect({ file, hits: count(text, 'eq(projectMemberships.user_id') }).toEqual({ file, hits: 0 });
      expect({ file, hits: count(text, 'getProjectMembership(') }).toEqual({ file, hits: 0 });
    }
  });
});

describe('route inventory', () => {
  it('every /projects/:id route carries a project access guard', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const routesDir = join(here, '..', 'src', 'routes');
    const files = readdirSync(routesDir).filter(
      (f) => f.endsWith('.ts') && /['"`]\/projects\/:/.test(readFileSync(join(routesDir, f), 'utf8')),
    );
    expect(files.length).toBeGreaterThan(10);

    const app = Fastify({ logger: false });
    decorate(app, caller());
    const found: Array<{ method: string; url: string; guarded: boolean }> = [];
    app.addHook('onRoute', (opts) => {
      if (!opts.url.startsWith('/projects/:')) return;
      const pre = opts.preHandler;
      const list = Array.isArray(pre) ? pre : pre ? [pre] : [];
      const guarded = list.some(
        (fn) => (fn as unknown as Record<symbol, unknown>)[PROJECT_ACCESS_GUARD] === true,
      );
      const methods = Array.isArray(opts.method) ? opts.method : [opts.method];
      for (const m of methods) found.push({ method: String(m), url: opts.url, guarded });
    });
    for (const f of files) {
      const mod = await import(`../src/routes/${f.replace(/\.ts$/, '.js')}`);
      await app.register(mod.default);
    }
    await app.ready();

    expect(found.length).toBeGreaterThan(40);
    const unguarded = found.filter((r) => !r.guarded && r.method !== 'HEAD');
    expect(unguarded).toEqual([]);
    await app.close();
  });
});
