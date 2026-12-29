import { describe, it, expect, vi, beforeEach } from 'vitest';

// createInvoiceFromTimeEntries bills a project's time entries into a draft
// invoice whose line items carry task titles, member names and hours. It must
// only read a project that belongs to the caller's org, and only when the
// caller is a member of that project or an org owner/admin (or a SuperUser).
//
// The db mock answers by table and ignores WHERE clauses, so each case seeds
// exactly the rows the real database would return for it.

const rowsByTable = new Map<unknown, unknown[]>();
const inserts: Array<{ table: unknown; values: unknown }> = [];

function chain(result: unknown[], onValues?: (v: unknown) => void) {
  const obj: any = {};
  obj.then = (resolve: Function, reject?: Function) =>
    Promise.resolve(result).then(resolve as any, reject as any);
  for (const k of ['where', 'orderBy', 'innerJoin', 'leftJoin', 'limit', 'groupBy', 'offset', 'set', 'onConflictDoNothing']) {
    obj[k] = vi.fn().mockReturnValue(obj);
  }
  obj.values = vi.fn((v: unknown) => {
    onValues?.(v);
    return obj;
  });
  obj.returning = vi.fn().mockResolvedValue(result);
  return obj;
}

vi.mock('../src/db/index.js', () => ({
  db: {
    select: vi.fn(() => ({ from: (t: unknown) => chain(rowsByTable.get(t) ?? []) })),
    insert: vi.fn((t: unknown) =>
      chain([{ id: 'inv-1', organization_id: 'org' }], (values) => inserts.push({ table: t, values })),
    ),
    update: vi.fn(() => chain([])),
    delete: vi.fn(() => chain([])),
    execute: vi.fn(async () => []),
    transaction: vi.fn(async (cb: any) => cb({})),
  },
  connection: { end: vi.fn() },
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    PORT: 4014,
    HOST: '0.0.0.0',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    CORS_ORIGIN: 'http://localhost:3000',
    LOG_LEVEL: 'info',
    RATE_LIMIT_MAX: 100,
    RATE_LIMIT_WINDOW_MS: 60000,
    BBB_API_INTERNAL_URL: 'http://api:4000',
    PUBLIC_URL: 'http://localhost',
    COOKIE_SECURE: false,
  },
}));

vi.mock('../src/services/rate.service.js', () => ({
  resolveRate: vi.fn(async () => ({ data: { rate_amount: 10000 } })),
}));

const ORG = '00000000-0000-0000-0000-0000000000a1';
const OTHER_ORG = '00000000-0000-0000-0000-0000000000b1';
const CALLER = '00000000-0000-0000-0000-00000000aaaa';
const PROJECT = '00000000-0000-0000-0000-000000000c01';
const TASK_TITLE = 'Quarterly planning task';
const WORKER_NAME = 'Pat Worker';

const INPUT = {
  project_id: PROJECT,
  client_id: 'client-1',
  date_from: '2026-12-01',
  date_to: '2026-12-31',
};

async function seed(opts: { projectOrg: string | null; isMember: boolean }) {
  const schema: any = await import('../src/db/schema/index.js');
  rowsByTable.clear();
  rowsByTable.set(schema.timeEntries, [
    {
      id: 'te-1',
      task_id: 'task-1',
      user_id: 'u-worker',
      minutes: 120,
      date: '2026-12-01',
      description: null,
      task_title: TASK_TITLE,
      task_project_id: PROJECT,
    },
  ]);
  rowsByTable.set(schema.users, [{ id: 'u-worker', display_name: WORKER_NAME }]);
  rowsByTable.set(
    schema.projects,
    opts.projectOrg ? [{ id: PROJECT, org_id: opts.projectOrg }] : [],
  );
  rowsByTable.set(schema.projectMemberships, opts.isMember ? [{ id: 'pm-1' }] : []);
  rowsByTable.set(schema.billClients, [
    { id: 'client-1', organization_id: ORG, name: 'Client', default_payment_terms_days: 30 },
  ]);
  return schema;
}

async function run(caller?: { role: string; isSuperuser: boolean }) {
  const svc = await import('../src/services/invoice.service.js');
  let error: unknown = null;
  try {
    await svc.createInvoiceFromTimeEntries(INPUT, ORG, CALLER, caller);
  } catch (err) {
    error = err;
  }
  return error as { statusCode?: number } | null;
}

function lineItemInserts(schema: any) {
  return inserts.filter((i) => i.table === schema.billLineItems);
}

describe('invoice from time entries: project access', () => {
  beforeEach(() => {
    vi.resetModules();
    inserts.length = 0;
  });

  it('refuses a project owned by another org and writes no line items', async () => {
    const schema = await seed({ projectOrg: OTHER_ORG, isMember: true });
    const error = await run({ role: 'owner', isSuperuser: false });
    expect(error?.statusCode).toBe(404);
    expect(lineItemInserts(schema)).toHaveLength(0);
    expect(JSON.stringify(inserts)).not.toContain(TASK_TITLE);
  });

  it('refuses a project id that matches no project in the caller org', async () => {
    const schema = await seed({ projectOrg: null, isMember: false });
    const error = await run({ role: 'admin', isSuperuser: false });
    expect(error?.statusCode).toBe(404);
    expect(lineItemInserts(schema)).toHaveLength(0);
  });

  it('refuses a member who is not on the project, without naming its people', async () => {
    const schema = await seed({ projectOrg: ORG, isMember: false });
    const error = await run({ role: 'member', isSuperuser: false });
    expect(error?.statusCode).toBe(404);
    expect(String((error as Error | null)?.message)).not.toContain(WORKER_NAME);
    expect(lineItemInserts(schema)).toHaveLength(0);
  });

  it('treats a call without caller details as a plain member', async () => {
    const schema = await seed({ projectOrg: ORG, isMember: false });
    const error = await run(undefined);
    expect(error?.statusCode).toBe(404);
    expect(lineItemInserts(schema)).toHaveLength(0);
  });

  it('bills the time of a project the member belongs to', async () => {
    const schema = await seed({ projectOrg: ORG, isMember: true });
    await run({ role: 'member', isSuperuser: false });
    const items = lineItemInserts(schema);
    expect(items).toHaveLength(1);
    expect(JSON.stringify(items[0]!.values)).toContain(TASK_TITLE);
  });

  it('lets an org admin bill any project in the org without a membership', async () => {
    const schema = await seed({ projectOrg: ORG, isMember: false });
    await run({ role: 'admin', isSuperuser: false });
    expect(lineItemInserts(schema)).toHaveLength(1);
  });

  it('lets an org owner bill any project in the org without a membership', async () => {
    const schema = await seed({ projectOrg: ORG, isMember: false });
    await run({ role: 'owner', isSuperuser: false });
    expect(lineItemInserts(schema)).toHaveLength(1);
  });
});
