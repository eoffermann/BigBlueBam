// GET /v1/tasks/analytics/count-by-phrase: counts come only from projects the
// caller is a member of (Bam's project read rule), with SuperUsers excepted.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const { mockDb, mockTx, calls } = vi.hoisted(() => {
  const calls = { innerJoin: 0, rows: [] as Array<{ id: string }> };
  const mockTx = { execute: vi.fn() };
  const where = vi.fn(async () => calls.rows);
  const innerJoin = vi.fn(() => {
    calls.innerJoin++;
    return { where };
  });
  const from = vi.fn(() => ({ where, innerJoin }));
  const mockDb = {
    select: vi.fn(() => ({ from })),
    transaction: vi.fn(async (cb: (tx: typeof mockTx) => Promise<unknown>) => cb(mockTx)),
    execute: vi.fn(),
  };
  return { mockDb, mockTx, calls };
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

vi.mock('../src/db/index.js', () => ({
  db: mockDb,
  connection: { end: vi.fn() },
}));

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));

vi.mock('../src/middleware/dual-read.js', () => ({
  shadowOnly: () => async () => {},
}));

import taskAnalyticsRoutes from '../src/routes/task-analytics.routes.js';

const ORG = '11111111-1111-1111-1111-111111111111';
const PROJECT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJECT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USERS = {
  member: { id: '22222222-2222-4222-8222-222222222222', role: 'member', is_superuser: false },
  guest: { id: '33333333-3333-4333-8333-333333333333', role: 'guest', is_superuser: false },
  admin: { id: '44444444-4444-4444-8444-444444444444', role: 'admin', is_superuser: false },
  superuser: { id: '55555555-5555-4555-8555-555555555555', role: 'owner', is_superuser: true },
} as const;
type Who = keyof typeof USERS;

/** Flatten a drizzle sql`` object into text (interpolated values appear inline). */
function sqlText(node: unknown): string {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(sqlText).join('');
  if (typeof node === 'object') {
    const o = node as { queryChunks?: unknown[]; value?: unknown; encoder?: unknown };
    if (Array.isArray(o.queryChunks)) return o.queryChunks.map(sqlText).join('');
    if (Array.isArray(o.value) && o.encoder === undefined) return (o.value as unknown[]).map(sqlText).join('');
    if ('value' in o) return `$(${String(o.value)})`;
  }
  return `$(${String(node)})`;
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (request) => {
    const who = request.headers['x-test-user'] as Who | undefined;
    if (who) (request as any).user = { ...USERS[who], org_id: ORG, active_org_id: ORG, kind: 'human' };
  });
  await app.register(taskAnalyticsRoutes);
  return app;
}

const SINCE = '2026-04-01T00:00:00Z';
const UNTIL = '2026-04-18T00:00:00Z';
const url = (extra = '') =>
  `/v1/tasks/analytics/count-by-phrase?phrase=rescue&buckets=day&since=${SINCE}&until=${UNTIL}${extra}`;

/** The SELECT the service ran, as text. */
function countQuery(): string {
  const select = mockTx.execute.mock.calls.find((c) => !sqlText(c[0]).includes('statement_timeout'));
  return select ? sqlText(select[0]) : '';
}

function membershipClauseFor(userId: string): RegExp {
  return new RegExp(
    `EXISTS \\(\\s*SELECT 1 FROM project_memberships pm\\s+WHERE pm\\.project_id = tasks\\.project_id\\s+AND pm\\.user_id = ${userId}::uuid`,
  );
}

describe('GET /v1/tasks/analytics/count-by-phrase project scoping', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    calls.innerJoin = 0;
    calls.rows = [];
    mockTx.execute.mockResolvedValue([]);
    app = await buildApp();
  });

  it('a member of project A: a phrase-only count is limited to their projects', async () => {
    const res = await app.inject({ method: 'GET', url: url(), headers: { 'x-test-user': 'member' } });
    expect(res.statusCode).toBe(200);
    expect(countQuery()).toMatch(membershipClauseFor(USERS.member.id));
  });

  it('a member of project A asking for project B gets nothing from B', async () => {
    calls.rows = []; // the membership join finds no row for B
    const res = await app.inject({
      method: 'GET',
      url: url(`&projects=${PROJECT_B}`),
      headers: { 'x-test-user': 'member' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().total).toBe(0);
    expect(res.json().buckets).toEqual([]);
    expect(calls.innerJoin).toBe(1);
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it('a member asking for A and B keeps only A, and the count still applies membership', async () => {
    calls.rows = [{ id: PROJECT_A }];
    const res = await app.inject({
      method: 'GET',
      url: url(`&projects=${PROJECT_A},${PROJECT_B}`),
      headers: { 'x-test-user': 'member' },
    });
    expect(res.statusCode).toBe(200);
    expect(calls.innerJoin).toBe(1);
    const q = countQuery();
    expect(q).toMatch(membershipClauseFor(USERS.member.id));
    expect(q).toContain(PROJECT_A);
    expect(q).not.toContain(PROJECT_B);
  });

  it('a guest is limited to their invited projects', async () => {
    const res = await app.inject({ method: 'GET', url: url(), headers: { 'x-test-user': 'guest' } });
    expect(res.statusCode).toBe(200);
    expect(countQuery()).toMatch(membershipClauseFor(USERS.guest.id));

    calls.rows = [];
    mockTx.execute.mockClear();
    const other = await app.inject({
      method: 'GET',
      url: url(`&projects=${PROJECT_B}`),
      headers: { 'x-test-user': 'guest' },
    });
    expect(other.json().total).toBe(0);
    expect(calls.innerJoin).toBe(1);
    expect(mockTx.execute).not.toHaveBeenCalled();
  });

  it('an org admin who is not a member of B gets nothing from B', async () => {
    calls.rows = [];
    const res = await app.inject({
      method: 'GET',
      url: url(`&projects=${PROJECT_B}`),
      headers: { 'x-test-user': 'admin' },
    });
    expect(res.json().total).toBe(0);
    expect(calls.innerJoin).toBe(1);
    expect(mockDb.transaction).not.toHaveBeenCalled();

    const all = await app.inject({ method: 'GET', url: url(), headers: { 'x-test-user': 'admin' } });
    expect(all.statusCode).toBe(200);
    expect(countQuery()).toMatch(membershipClauseFor(USERS.admin.id));
  });

  it('a SuperUser counts the whole org without a membership join', async () => {
    calls.rows = [{ id: PROJECT_B }];
    const res = await app.inject({
      method: 'GET',
      url: url(`&projects=${PROJECT_B}`),
      headers: { 'x-test-user': 'superuser' },
    });
    expect(res.statusCode).toBe(200);
    expect(calls.innerJoin).toBe(0);
    const q = countQuery();
    expect(q).not.toContain('project_memberships');
    expect(q).toContain(PROJECT_B);
  });
});
