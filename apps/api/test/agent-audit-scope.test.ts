import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// GET /v1/agents/:agent_user_id/audit returns activity only for agent and
// service accounts, and only rows in projects of the caller's active org;
// callers who are not org admins see only projects they belong to. The
// agent must be a member of that org or, once removed, still have activity
// there that the caller can see.

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', SESSION_TTL_SECONDS: 604800 },
}));

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-db-mock.js');
  return { db: m.db, connection: { end: vi.fn() } };
});

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));

import { reset, state } from './helpers/table-db-mock.js';
import agentRoutes from '../src/routes/agent.routes.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_A_PROJECT = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const HUMAN_U = 'c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0';
const AGENT_U = 'e0e0e0e0-e0e0-4e0e-8e0e-e0e0e0e0e0e0';

function caller(role: string) {
  return {
    id: 'd0d0d0d0-d0d0-4d0d-8d0d-d0d0d0d0d0d0',
    org_id: ORG_A,
    active_org_id: ORG_A,
    role,
    is_superuser: false,
    api_key_scope: null,
  };
}

async function build(user: ReturnType<typeof caller>) {
  const app = Fastify({ logger: false });
  app.decorate('requireCan', () => async () => {});
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (request) => {
    (request as any).user = user;
  });
  await app.register(agentRoutes);
  await app.ready();
  return app;
}

function activitySelect() {
  return state.calls.find((c) => c.op === 'select' && c.table === 'activity_log');
}

describe('agent audit is limited to what the caller can see', () => {
  let kind: string;
  let memberOfOrgA: boolean;
  let hasOrgActivity: boolean;

  beforeEach(() => {
    kind = 'human';
    memberOfOrgA = true;
    hasOrgActivity = true;
    reset((call) => {
      if (call.op === 'select' && call.table === 'users') return [{ org_id: ORG_A, kind }];
      if (call.op === 'select' && call.table === 'organization_memberships') {
        return memberOfOrgA ? [{ org_id: ORG_A }] : [];
      }
      if (call.op === 'select' && call.table === 'activity_log') {
        if (!hasOrgActivity) return [];
        return [
          {
            id: 'al1',
            actor_id: AGENT_U,
            project_id: ORG_A_PROJECT,
            action: 'task.created',
            details: { title: 'Org A item' },
            created_at: new Date('2026-12-01T00:00:00Z'),
          },
        ];
      }
      return [];
    });
  });

  it('returns 404 for a human target and reads no activity rows', async () => {
    const app = await build(caller('guest'));
    const res = await app.inject({ method: 'GET', url: `/v1/agents/${HUMAN_U}/audit` });
    expect(res.body).not.toContain('Org A item');
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('returns 404 for an agent that is not a member and has no activity in the caller org', async () => {
    kind = 'agent';
    memberOfOrgA = false;
    hasOrgActivity = false;
    const app = await build(caller('admin'));
    const res = await app.inject({ method: 'GET', url: `/v1/agents/${AGENT_U}/audit` });
    expect(res.statusCode).toBe(404);
    // The only activity read was the existence check, limited to the org.
    const reads = state.calls.filter((c) => c.op === 'select' && c.table === 'activity_log');
    expect(reads).toHaveLength(1);
    expect(reads[0]!.whereText).toContain(ORG_A);
    await app.close();
  });

  it('lets an org admin audit a removed agent that has activity in the org', async () => {
    kind = 'agent';
    memberOfOrgA = false;
    const app = await build(caller('admin'));
    const res = await app.inject({ method: 'GET', url: `/v1/agents/${AGENT_U}/audit` });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toHaveLength(1);
    for (const c of state.calls.filter((x) => x.op === 'select' && x.table === 'activity_log')) {
      expect(c.whereText).toContain(ORG_A);
    }
    await app.close();
  });

  it('does not let a member probe a removed agent whose activity is only in projects they are not in', async () => {
    kind = 'agent';
    memberOfOrgA = false;
    hasOrgActivity = false;
    const app = await build(caller('member'));
    const res = await app.inject({ method: 'GET', url: `/v1/agents/${AGENT_U}/audit` });
    expect(res.statusCode).toBe(404);
    const reads = state.calls.filter((c) => c.op === 'select' && c.table === 'activity_log');
    expect(reads[0]!.whereText).toContain('project_memberships');
    await app.close();
  });

  it('lets a member read an org agent, limited to the org and to their own projects', async () => {
    kind = 'service';
    const app = await build(caller('member'));
    const res = await app.inject({ method: 'GET', url: `/v1/agents/${AGENT_U}/audit` });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toHaveLength(1);
    const q = activitySelect()!;
    expect(q.methods).toContain('innerJoin');
    expect(q.whereText).toContain(ORG_A);
    expect(q.whereText).toContain('project_memberships');
    await app.close();
  });

  it('lets an org admin read every project of the org without the project filter', async () => {
    kind = 'agent';
    const app = await build(caller('admin'));
    const res = await app.inject({ method: 'GET', url: `/v1/agents/${AGENT_U}/audit` });
    expect(res.statusCode).toBe(200);
    const q = activitySelect()!;
    expect(q.whereText).toContain(ORG_A);
    expect(q.whereText).not.toContain('project_memberships');
    await app.close();
  });
});
