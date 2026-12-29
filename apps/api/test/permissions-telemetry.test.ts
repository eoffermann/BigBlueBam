import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Permission-check telemetry must never change a response: a failing
// divergence insert is logged and the request carries on.

const SECRET = 's'.repeat(40);

const { selectResults, insertImpl } = vi.hoisted(() => ({
  selectResults: [] as unknown[][],
  insertImpl: { fn: (_values: unknown): Promise<unknown> => Promise.resolve() },
}));

vi.mock('../src/env.js', () => ({
  env: {
    INTERNAL_HELPDESK_SECRET: 'h'.repeat(40),
    INTERNAL_SERVICE_SECRET: 's'.repeat(40),
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
  },
}));

vi.mock('../src/db/index.js', () => {
  // Each db.select() takes the next queued result; every builder method
  // returns the same chain, which resolves to that result when awaited.
  const select = () => {
    const rows = selectResults.shift() ?? [];
    const chain: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'limit', 'innerJoin', 'leftJoin', 'orderBy']) {
      chain[m] = () => chain;
    }
    chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject);
    return chain;
  };
  const insert = () => ({ values: (v: unknown) => insertImpl.fn(v) });
  return { db: { select, insert }, connection: { end: vi.fn() } };
});

import internalPermissionsRoutes, {
  divergenceRouteColumns,
} from '../src/routes/internal-permissions.routes.js';
import { recordDivergence } from '../src/services/permissions-telemetry.service.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';

function queueNonSuperuserContext() {
  selectResults.push(
    [{ id: USER_ID, is_superuser: false, kind: 'human' }], // users
    [], // memberships
    [], // overrides
  );
}

describe('POST /internal/permissions/dual-read telemetry', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    selectResults.length = 0;
    insertImpl.fn = () => Promise.resolve();
    app = Fastify({ logger: false });
    await app.register(internalPermissionsRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app?.close();
  });

  it('a failing divergence insert does not change the response', async () => {
    queueNonSuperuserContext();
    insertImpl.fn = () => Promise.reject(new Error('insert failed'));
    const res = await app.inject({
      method: 'POST',
      url: '/internal/permissions/dual-read',
      headers: { 'x-internal-secret': SECRET },
      payload: { user_id: USER_ID, permission_id: 'bam.task.create', scope: { org_id: ORG_ID, project_id: null } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.decision).toBe('deny');
  });

  it('an insert that throws synchronously does not change the response', async () => {
    queueNonSuperuserContext();
    insertImpl.fn = () => {
      throw new Error('insert threw');
    };
    const res = await app.inject({
      method: 'POST',
      url: '/internal/permissions/dual-read',
      headers: { 'x-internal-secret': SECRET },
      payload: { user_id: USER_ID, permission_id: 'bam.task.create', scope: { org_id: ORG_ID, project_id: null } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.decision).toBe('deny');
  });

  it("records a satellite check's route method and service-qualified path", async () => {
    queueNonSuperuserContext();
    const inserted: Array<Record<string, unknown>> = [];
    insertImpl.fn = (v) => {
      inserted.push(v as Record<string, unknown>);
      return Promise.resolve();
    };
    const res = await app.inject({
      method: 'POST',
      url: '/internal/permissions/dual-read',
      headers: { 'x-internal-secret': SECRET },
      payload: {
        user_id: USER_ID,
        permission_id: 'bam.task.create',
        agent_policy_decision: 'allow',
        scope: { org_id: ORG_ID, project_id: null },
        route_method: 'DELETE',
        route_path: '/v1/channels/:id',
        source: 'banter-api',
      },
    });
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(inserted.length).toBe(1));
    expect(inserted[0]).toMatchObject({
      route_method: 'DELETE',
      route_path: 'banter-api:/v1/channels/:id',
      resolved_decision: 'deny',
      is_divergent: true,
    });
  });
});

describe('divergenceRouteColumns', () => {
  it('MCP tool checks keep method MCP and a tool: path', () => {
    expect(divergenceRouteColumns({ tool_name: 'banter_post_message' })).toEqual({
      route_method: 'MCP',
      route_path: 'tool:banter_post_message',
    });
  });

  it('satellite checks record the real method and a service-qualified path', () => {
    expect(
      divergenceRouteColumns({ route_method: 'GET', route_path: '/v1/assets/:id', source: 'bin-api' }),
    ).toEqual({ route_method: 'GET', route_path: 'bin-api:/v1/assets/:id' });
  });

  it('satellite checks with no service name fall back to a satellite: prefix', () => {
    expect(divergenceRouteColumns({ route_method: 'GET', route_path: '/v1/x' })).toEqual({
      route_method: 'GET',
      route_path: 'satellite:/v1/x',
    });
  });

  it('callers that send no route context keep the previous shape', () => {
    expect(divergenceRouteColumns({})).toEqual({ route_method: 'MCP', route_path: null });
  });
});

describe('recordDivergence', () => {
  it('logs and resolves when the insert fails', async () => {
    insertImpl.fn = () => Promise.reject(new Error('insert failed'));
    const warn = vi.fn();
    await expect(
      recordDivergence({
        user_id: USER_ID,
        org_id: ORG_ID,
        permission_id: 'bam.task.create',
        scope_type: 'org',
        scope_id: ORG_ID,
        legacy_decision: 'unknown',
        resolved: { decision: 'deny', reason: 'implicit_deny' },
        route_method: 'POST',
        route_path: '/tasks',
        logger: { warn },
      }),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringContaining('failed to insert divergence row'),
    );
  });

  it('resolves even when the logger itself throws', async () => {
    insertImpl.fn = () => Promise.reject(new Error('insert failed'));
    await expect(
      recordDivergence({
        user_id: USER_ID,
        org_id: ORG_ID,
        permission_id: 'bam.task.create',
        scope_type: 'org',
        scope_id: ORG_ID,
        legacy_decision: 'allow',
        resolved: { decision: 'deny', reason: 'implicit_deny' },
        route_method: 'POST',
        route_path: '/tasks',
        logger: {
          warn: () => {
            throw new Error('logger broken');
          },
        },
      }),
    ).resolves.toBeUndefined();
  });
});
