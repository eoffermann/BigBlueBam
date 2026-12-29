import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { PgDialect } from 'drizzle-orm/pg-core';

// POST /internal/permissions/dual-read is the resolver endpoint mcp-server
// and the satellite apis call. These tests cover the two inputs it must
// honour: the org in the scope (built-in roles live on org-scope
// memberships) and the MCP tool name (agent-policy allowed_tools are
// tool-name globs).

const SECRET = 's'.repeat(40);

const { mockDb, whereArgs, queue, recordDivergence } = vi.hoisted(() => {
  const queue: unknown[][] = [];
  const whereArgs: unknown[] = [];
  const mockDb = {
    select: (..._cols: unknown[]) => ({
      from: (_table: unknown) => ({
        where: (cond: unknown) => {
          whereArgs.push(cond);
          const rows = queue.shift() ?? [];
          const p = Promise.resolve(rows);
          return {
            limit: () => p,
            then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => p.then(res, rej),
          };
        },
      }),
    }),
  };
  return { mockDb, whereArgs, queue, recordDivergence: vi.fn(async () => undefined) };
});

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    INTERNAL_HELPDESK_SECRET: 'h'.repeat(40),
    INTERNAL_SERVICE_SECRET: 's'.repeat(40),
  },
}));

vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));

vi.mock('../src/services/permissions-telemetry.service.js', () => ({ recordDivergence }));

import internalPermissionsRoutes from '../src/routes/internal-permissions.routes.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const MEMBER_GROUP = '33333333-3333-4333-8333-333333333333';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(internalPermissionsRoutes);
  return app;
}

function queueContext(opts: {
  kind?: 'human' | 'agent' | 'service';
  grants: Record<string, boolean>;
  allowedTools?: string[];
}) {
  const kind = opts.kind ?? 'human';
  queue.push([{ id: USER, is_superuser: false, kind }]);
  queue.push([{ group_id: MEMBER_GROUP, scope_type: 'org', scope_id: ORG, detached_at: null }]);
  queue.push(
    Object.entries(opts.grants).map(([permission_id, granted]) => ({
      group_id: MEMBER_GROUP,
      permission_id,
      granted,
    })),
  );
  queue.push([]); // account overrides
  if (kind !== 'human') {
    queue.push([{ enabled: true, allowed_tools: opts.allowedTools ?? ['*'] }]);
  }
}

function post(app: FastifyInstance, body: Record<string, unknown>) {
  return app.inject({
    method: 'POST',
    url: '/internal/permissions/dual-read',
    headers: { 'x-internal-secret': SECRET, 'content-type': 'application/json' },
    payload: body,
  });
}

describe('POST /internal/permissions/dual-read', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    queue.length = 0;
    whereArgs.length = 0;
    recordDivergence.mockClear();
    app = await buildApp();
  });

  it('loads org-scope memberships for the org in the scope and allows a granted action', async () => {
    queueContext({ grants: { 'bam.task.create': true } });
    const res = await post(app, {
      user_id: USER,
      permission_id: 'bam.task.create',
      scope: { org_id: ORG },
      tool_name: 'create_task',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ decision: 'allow', reason: 'org_group_default' });

    // The memberships query (second where) is filtered by the scope's org.
    const membershipsQuery = new PgDialect().sqlToQuery(whereArgs[1] as never);
    expect(membershipsQuery.params).toContain(ORG);

    expect(recordDivergence).toHaveBeenCalledWith(
      expect.objectContaining({ org_id: ORG, scope_type: 'org', route_path: 'tool:create_task' }),
    );
  });

  it('denies an action the group does not grant', async () => {
    queueContext({ grants: { 'bam.task.delete': false } });
    const res = await post(app, {
      user_id: USER,
      permission_id: 'bam.task.delete',
      scope: { org_id: ORG },
    });
    expect(res.json().data.decision).toBe('deny');
  });

  it('matches a narrowed agent policy against the tool name', async () => {
    queueContext({
      kind: 'service',
      grants: { 'bam.task.create': true, 'bam.task.delete': true },
      allowedTools: ['create_task'],
    });
    const allowed = await post(app, {
      user_id: USER,
      permission_id: 'bam.task.create',
      scope: { org_id: ORG },
      tool_name: 'create_task',
    });
    expect(allowed.json().data.decision).toBe('allow');

    queueContext({
      kind: 'service',
      grants: { 'bam.task.create': true, 'bam.task.delete': true },
      allowedTools: ['create_task'],
    });
    const denied = await post(app, {
      user_id: USER,
      permission_id: 'bam.task.delete',
      scope: { org_id: ORG },
      tool_name: 'delete_task',
    });
    expect(denied.json().data).toMatchObject({ decision: 'deny', reason: 'agent_tool_not_allowed' });
  });

  it('passes the tool name through, so a permission-id glob does not stand in for a tool name', async () => {
    // 'bam.*' covers bam_* tool names only; create_task is not one of them,
    // which is what the outer agent-policy gate decides too.
    queueContext({ kind: 'service', grants: { 'bam.task.create': true }, allowedTools: ['bam.*'] });
    const res = await post(app, {
      user_id: USER,
      permission_id: 'bam.task.create',
      scope: { org_id: ORG },
      tool_name: 'create_task',
    });
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'agent_tool_not_allowed' });
  });

  it('rejects calls without the internal secret', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/permissions/dual-read',
      payload: { user_id: USER, permission_id: 'bam.task.create' },
    });
    expect(res.statusCode).toBe(401);
  });
});
