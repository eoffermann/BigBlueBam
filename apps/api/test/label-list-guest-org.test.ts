import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// GET /labels for a Guest returns labels from the Guest's project
// memberships in the active org only. A Guest can hold memberships in
// projects of more than one org.
//
// The db mock answers each select from in-memory rows, applying the
// WHERE clause's parameters the way Postgres would for these queries: a
// membership row matches when its user id is a parameter and, if the query
// names an org, when its project's org is a parameter; a label row matches
// when its project id is a parameter.

type Op = { op: string; args: unknown[] };

const { mockDb, memberships, labelRows } = vi.hoisted(() => {
  const memberships: Array<{ user_id: string; project_id: string; org_id: string }> = [];
  const labelRows: Array<{ id: string; project_id: string; name: string; position: number }> = [];
  const mockDb: any = {
    select: vi.fn((fields: Record<string, unknown> | undefined) => {
      const ops: Op[] = [];
      const p: any = new Proxy(function () {}, {
        get(_t, prop) {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
              Promise.resolve()
                .then(() => (globalThis as any).__answerLabelQuery(fields, ops))
                .then(res, rej);
          }
          return (...args: unknown[]) => {
            ops.push({ op: String(prop), args });
            return p;
          };
        },
      });
      return p;
    }),
  };
  return { mockDb, memberships, labelRows };
});

const dialect = new PgDialect();

function whereParams(ops: Op[]): unknown[] {
  const where = ops.find((o) => o.op === 'where')?.args[0] as SQL | undefined;
  return where ? dialect.sqlToQuery(where).params : [];
}

const ORG_A = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const ORG_B = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const GUEST = '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d';
const PROJECT_A = '1a000000-0000-4000-8000-000000000001';
const PROJECT_B = '1b000000-0000-4000-8000-000000000001';
const ALL_ORGS = [ORG_A, ORG_B];

(globalThis as any).__answerLabelQuery = (fields: Record<string, unknown> | undefined, ops: Op[]) => {
  const params = whereParams(ops);
  if (fields && 'name' in fields) {
    return labelRows.filter((l) => params.includes(l.project_id));
  }
  if (fields && 'project_id' in fields) {
    const namesOrg = params.some((v) => ALL_ORGS.includes(v as string));
    return memberships
      .filter((m) => params.includes(m.user_id) && (!namesOrg || params.includes(m.org_id)))
      .map((m) => ({ project_id: m.project_id }));
  }
  if (fields && 'id' in fields) {
    // Projects, filtered by org when the query names one.
    const all = [
      { id: PROJECT_A, org_id: ORG_A },
      { id: PROJECT_B, org_id: ORG_B },
    ];
    const namesOrg = params.some((v) => ALL_ORGS.includes(v as string));
    return all.filter((p) => !namesOrg || params.includes(p.org_id)).map((p) => ({ id: p.id }));
  }
  return [];
};

vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));
vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', SESSION_SECRET: 'a'.repeat(32), SESSION_TTL_SECONDS: 604800 },
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: { user?: unknown }, reply: { status: (n: number) => { send: (b: unknown) => unknown } }) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => undefined,
}));

import labelRoutes from '../src/routes/label.routes.js';

let currentUser: Record<string, unknown> | null = null;
let app: FastifyInstance;

async function buildApp() {
  const a = Fastify({ logger: false });
  a.decorate('requireCan', () => async () => undefined);
  a.decorateRequest('user', null);
  a.addHook('preHandler', async (request) => {
    (request as any).user = currentUser;
  });
  await a.register(labelRoutes);
  await a.ready();
  return a;
}

beforeEach(async () => {
  memberships.length = 0;
  labelRows.length = 0;
  memberships.push(
    { user_id: GUEST, project_id: PROJECT_A, org_id: ORG_A },
    { user_id: GUEST, project_id: PROJECT_B, org_id: ORG_B },
  );
  labelRows.push(
    { id: 'la', project_id: PROJECT_A, name: 'org-a-label', position: 0 },
    { id: 'lb', project_id: PROJECT_B, name: 'org-b-label', position: 0 },
  );
  app = await buildApp();
});

afterAll(async () => {
  await app?.close();
});

function guestIn(orgId: string) {
  currentUser = { id: GUEST, org_id: orgId, active_org_id: orgId, role: 'guest', is_superuser: false };
}

describe('GET /labels for a Guest with memberships in two orgs', () => {
  it('returns only the active org labels when org A is active', async () => {
    guestIn(ORG_A);
    const res = await app.inject({ method: 'GET', url: '/labels' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.map((l: { name: string }) => l.name)).toEqual(['org-a-label']);
  });

  it('returns only the active org labels when org B is active', async () => {
    guestIn(ORG_B);
    const res = await app.inject({ method: 'GET', url: '/labels' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.map((l: { name: string }) => l.name)).toEqual(['org-b-label']);
  });
});

describe('GET /labels for a SuperUser', () => {
  it('returns only the labels of the org being viewed', async () => {
    for (const [org, expected] of [
      [ORG_A, ['org-a-label']],
      [ORG_B, ['org-b-label']],
    ] as const) {
      currentUser = { id: GUEST, org_id: org, active_org_id: org, role: 'owner', is_superuser: true };
      const res = await app.inject({ method: 'GET', url: '/labels' });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.map((l: { name: string }) => l.name)).toEqual(expected);
    }
  });
});
