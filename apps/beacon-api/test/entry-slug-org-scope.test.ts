import { randomUUID } from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getTableName, type Table } from 'drizzle-orm';

// ---------------------------------------------------------------------------
// Beacon slugs belong to one organization. These tests cover every place that
// turns a slug into a beacon row: upsert-by-slug, the read guard used by
// GET /beacons/:id and GET /beacons/by-slug/:slug, the collaboration socket
// access check, and slug generation for new beacons.
//
// The db mock below emulates the real tables closely enough for equality
// lookups: a SELECT returns the rows whose values match every bound parameter
// of its WHERE clause (so a lookup that omits organization_id sees rows from
// every org, as Postgres would), INSERT honours the (organization_id, slug)
// unique key, and UPDATE rewrites the matching rows in place and records the
// write so a test can assert nothing was written.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  execute: vi.fn(),
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    select: h.select,
    insert: h.insert,
    update: h.update,
    delete: vi.fn(),
    transaction: vi.fn(),
    execute: h.execute,
  },
  connection: { end: vi.fn() },
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    PORT: 4004,
    HOST: '0.0.0.0',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    CORS_ORIGIN: 'http://localhost:3000',
    LOG_LEVEL: 'info',
    RATE_LIMIT_MAX: 100,
    RATE_LIMIT_WINDOW_MS: 60000,
    S3_ENDPOINT: 'http://minio:9000',
    S3_ACCESS_KEY: 'minioadmin',
    S3_SECRET_KEY: 'minioadmin',
    S3_BUCKET: 'beacon-uploads',
    S3_REGION: 'us-east-1',
    QDRANT_URL: 'http://qdrant:6333',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    COOKIE_SECURE: false,
  },
}));

vi.mock('../src/lib/sanitize.js', () => ({
  sanitizeHtml: (html: string) => html,
}));

// ---------------------------------------------------------------------------
// Emulated tables
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

interface FakeDb {
  entries: Row[];
  memberships: Row[];
  versions: Row[];
  updates: Array<{ id: unknown; set: Row }>;
  /** Runs right before a beacon_entries INSERT, to emulate a concurrent writer. */
  beforeEntryInsert?: () => void;
}

let fake: FakeDb;

const dialect = new PgDialect();

function whereParams(cond: unknown): unknown[] {
  if (!cond) return [];
  return dialect.sqlToQuery(cond as never).params;
}

function matches(row: Row, params: unknown[]): boolean {
  const values = Object.values(row);
  return params.every((p) => values.some((v) => v === p));
}

function sourceFor(table: unknown): Row[] {
  const name = getTableName(table as Table);
  if (name === 'beacon_entries') return fake.entries;
  if (name === 'project_memberships') return fake.memberships;
  return [];
}

function selectBuilder(fields?: Record<string, unknown>) {
  let table: unknown;
  let where: unknown;
  let limit = Number.POSITIVE_INFINITY;
  const b: Record<string, unknown> = {};
  const self = () => b;
  b.from = (t: unknown) => {
    table = t;
    return b;
  };
  b.leftJoin = self;
  b.innerJoin = self;
  b.orderBy = self;
  b.where = (c: unknown) => {
    where = c;
    return b;
  };
  b.limit = (n: number) => {
    limit = n;
    return b;
  };
  const run = () => {
    const params = whereParams(where);
    const found = sourceFor(table)
      .filter((r) => matches(r, params))
      .slice(0, limit);
    if (fields && 'beacon' in fields) {
      return found.map((r) => ({ beacon: { ...r }, owner_name: null, project_name: null }));
    }
    return found.map((r) => ({ ...r }));
  };
  b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve().then(run).then(res, rej);
  return b;
}

function insertBuilder(table: unknown) {
  let values: Row = {};
  let conflict: 'none' | 'nothing' | 'update' = 'none';
  const b: Record<string, unknown> = {};
  b.values = (v: Row) => {
    values = v;
    return b;
  };
  b.onConflictDoNothing = () => {
    conflict = 'nothing';
    return b;
  };
  b.onConflictDoUpdate = () => {
    conflict = 'update';
    return b;
  };
  const run = (shape?: unknown): Row[] => {
    const name = getTableName(table as Table);
    if (name === 'beacon_versions') {
      fake.versions.push({ ...values });
      return [{ id: randomUUID() }];
    }
    if (name !== 'beacon_entries') return [];
    fake.beforeEntryInsert?.();
    const clash = fake.entries.find(
      (r) => r.organization_id === values.organization_id && r.slug === values.slug,
    );
    if (clash) {
      if (conflict === 'none') throw new Error('duplicate key value violates unique constraint');
      if (conflict === 'nothing') return [];
      return shape ? [{ entry: { ...clash }, created: false }] : [{ ...clash }];
    }
    const row: Row = { id: randomUUID(), ...values };
    fake.entries.push(row);
    return shape ? [{ entry: { ...row }, created: true }] : [{ ...row }];
  };
  b.returning = (shape?: unknown) => Promise.resolve().then(() => run(shape));
  b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve()
      .then(() => {
        run();
        return undefined;
      })
      .then(res, rej);
  return b;
}

function updateBuilder(table: unknown) {
  let setv: Row = {};
  let where: unknown;
  const b: Record<string, unknown> = {};
  b.set = (v: Row) => {
    setv = v;
    return b;
  };
  b.where = (c: unknown) => {
    where = c;
    return b;
  };
  const run = () => {
    const params = whereParams(where);
    const rows = sourceFor(table).filter((r) => matches(r, params));
    for (const r of rows) {
      Object.assign(r, setv);
      fake.updates.push({ id: r.id, set: { ...setv } });
    }
    return rows.map((r) => ({ ...r }));
  };
  b.returning = () => Promise.resolve().then(run);
  b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve().then(run).then(res, rej);
  return b;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const USER_A1 = '00000000-0000-4000-8000-0000000000a1';
const USER_A2 = '00000000-0000-4000-8000-0000000000a2';
const USER_B1 = '00000000-0000-4000-8000-0000000000b1';
const PROJECT_A = '00000000-0000-4000-8000-0000000000c1';

function entry(overrides: Row = {}): Row {
  return {
    id: randomUUID(),
    slug: 'incident-runbook',
    title: 'Incident runbook',
    summary: null,
    body_markdown: 'original body',
    body_html: null,
    version: 3,
    status: 'Active',
    visibility: 'Organization',
    created_by: USER_A1,
    owned_by: USER_A1,
    project_id: null,
    organization_id: ORG_A,
    expires_at: new Date('2027-01-01'),
    metadata: {},
    ...overrides,
  };
}

const MEMBER = { role: 'member', is_superuser: false };
const VIEWER = { role: 'viewer', is_superuser: false };
const ADMIN = { role: 'admin', is_superuser: false };
const SUPERUSER = { role: 'member', is_superuser: true };

const EDIT = {
  slug: 'incident-runbook',
  title: 'Incident runbook (revised)',
  body_markdown: 'revised body',
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  fake = { entries: [], memberships: [], versions: [], updates: [] };
  h.select.mockImplementation((fields?: Record<string, unknown>) => selectBuilder(fields));
  h.insert.mockImplementation((table: unknown) => insertBuilder(table));
  h.update.mockImplementation((table: unknown) => updateBuilder(table));
  h.execute.mockResolvedValue({ rows: [] });
});

async function loadUpsert() {
  return import('../src/services/entry-upsert.service.js');
}

// ---------------------------------------------------------------------------
// Upsert-by-slug: other orgs
// ---------------------------------------------------------------------------

describe('upsert-by-slug only resolves slugs inside the caller org', () => {
  it('creates a separate entry for org B when the slug exists only in org A', async () => {
    const orgAEntry = entry({ visibility: 'Private', body_markdown: 'org A body' });
    fake.entries.push(orgAEntry);
    const { upsertEntryBySlug } = await loadUpsert();

    const result = await upsertEntryBySlug(
      { ...EDIT, visibility: 'Public' },
      USER_B1,
      ORG_B,
      MEMBER,
    );

    expect(fake.updates).toEqual([]);
    expect(result.created).toBe(true);
    expect(result.data.organization_id).toBe(ORG_B);
    expect(result.data.id).not.toBe(orgAEntry.id);
    expect(result.data.slug).toBe('incident-runbook');
    // Org A's row is untouched.
    expect(orgAEntry.body_markdown).toBe('org A body');
    expect(orgAEntry.version).toBe(3);
    expect(orgAEntry.visibility).toBe('Private');
  });

  it('never writes to or returns another org\'s Public entry, even for an org admin', async () => {
    const orgAEntry = entry({ slug: 'expense-policy', visibility: 'Public' });
    fake.entries.push(orgAEntry);
    const { upsertEntryBySlug } = await loadUpsert();

    const result = await upsertEntryBySlug(
      { slug: 'expense-policy', title: 'Expense policy', body_markdown: 'org B body' },
      USER_B1,
      ORG_B,
      ADMIN,
    );

    expect(fake.updates).toEqual([]);
    expect(result.data.organization_id).toBe(ORG_B);
    expect(result.data.id).not.toBe(orgAEntry.id);
    expect(orgAEntry.body_markdown).toBe('original body');
  });

  it('a SuperUser upsert resolves the slug in their active org only', async () => {
    const orgAEntry = entry({ slug: 'salary-bands', visibility: 'Private' });
    fake.entries.push(orgAEntry);
    const { upsertEntryBySlug } = await loadUpsert();

    const result = await upsertEntryBySlug(
      { slug: 'salary-bands', title: 'Salary bands', body_markdown: 'org B body' },
      USER_B1,
      ORG_B,
      SUPERUSER,
    );

    expect(fake.updates).toEqual([]);
    expect(result.data.organization_id).toBe(ORG_B);
  });
});

// ---------------------------------------------------------------------------
// Upsert-by-slug: inside one org, visibility and edit rights apply
// ---------------------------------------------------------------------------

describe('upsert-by-slug applies visibility and edit rights inside the org', () => {
  it('refuses a member updating another user\'s Private entry and returns no row', async () => {
    fake.entries.push(entry({ visibility: 'Private' }));
    const { upsertEntryBySlug } = await loadUpsert();

    const err = await upsertEntryBySlug(EDIT, USER_A2, ORG_A, MEMBER).catch((e: unknown) => e);

    expect(err).toMatchObject({ statusCode: 409 });
    expect(JSON.stringify(err)).not.toContain('original body');
    expect(fake.updates).toEqual([]);
    expect(fake.versions).toEqual([]);
  });

  it('refuses an org admin updating a Private entry they cannot read', async () => {
    fake.entries.push(entry({ visibility: 'Private' }));
    const { upsertEntryBySlug } = await loadUpsert();

    await expect(upsertEntryBySlug(EDIT, USER_A2, ORG_A, ADMIN)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(fake.updates).toEqual([]);
  });

  it('refuses a member updating another user\'s Organization entry', async () => {
    fake.entries.push(entry({ visibility: 'Organization' }));
    const { upsertEntryBySlug } = await loadUpsert();

    await expect(upsertEntryBySlug(EDIT, USER_A2, ORG_A, MEMBER)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(fake.updates).toEqual([]);
  });

  it('refuses a viewer updating another user\'s Organization entry', async () => {
    fake.entries.push(entry({ visibility: 'Organization' }));
    const { upsertEntryBySlug } = await loadUpsert();

    await expect(upsertEntryBySlug(EDIT, USER_A2, ORG_A, VIEWER)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(fake.updates).toEqual([]);
  });

  it('refuses an admin who is not in the project updating a project-scoped entry', async () => {
    fake.entries.push(entry({ visibility: 'Organization', project_id: PROJECT_A }));
    const { upsertEntryBySlug } = await loadUpsert();

    await expect(upsertEntryBySlug(EDIT, USER_A2, ORG_A, ADMIN)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(fake.updates).toEqual([]);
  });

  it('does not return or change another user\'s Private entry created concurrently', async () => {
    fake.beforeEntryInsert = () => {
      if (fake.entries.length === 0) fake.entries.push(entry({ visibility: 'Private' }));
    };
    const { upsertEntryBySlug } = await loadUpsert();

    await expect(upsertEntryBySlug(EDIT, USER_A2, ORG_A, MEMBER)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(fake.updates).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Upsert-by-slug: allowed paths keep working
// ---------------------------------------------------------------------------

describe('upsert-by-slug still serves legitimate callers', () => {
  it('creates a new entry when the slug is free in the caller org', async () => {
    const { upsertEntryBySlug } = await loadUpsert();

    const result = await upsertEntryBySlug(EDIT, USER_A1, ORG_A, MEMBER);

    expect(result.created).toBe(true);
    expect(result.data.organization_id).toBe(ORG_A);
    expect(result.data.owned_by).toBe(USER_A1);
    expect(result.idempotency_key).toBe('slug:incident-runbook');
    expect(fake.versions).toHaveLength(1);
  });

  it('lets the owner update their own Private entry and bumps the version', async () => {
    const own = entry({ visibility: 'Private' });
    fake.entries.push(own);
    const { upsertEntryBySlug } = await loadUpsert();

    const result = await upsertEntryBySlug(EDIT, USER_A1, ORG_A, MEMBER);

    expect(result.created).toBe(false);
    expect(result.data.id).toBe(own.id);
    expect(result.data.version).toBe(4);
    expect(result.data.body_markdown).toBe('revised body');
    expect(fake.versions).toHaveLength(1);
  });

  it('lets an org admin update another member\'s Organization entry', async () => {
    const other = entry({ visibility: 'Organization' });
    fake.entries.push(other);
    const { upsertEntryBySlug } = await loadUpsert();

    const result = await upsertEntryBySlug(EDIT, USER_A2, ORG_A, ADMIN);

    expect(result.created).toBe(false);
    expect(result.data.id).toBe(other.id);
    expect(result.data.title).toBe('Incident runbook (revised)');
  });

  it('lets an admin who is a project member update a project-scoped entry', async () => {
    const scoped = entry({ visibility: 'Project', project_id: PROJECT_A });
    fake.entries.push(scoped);
    fake.memberships.push({ id: randomUUID(), project_id: PROJECT_A, user_id: USER_A2 });
    const { upsertEntryBySlug } = await loadUpsert();

    const result = await upsertEntryBySlug(EDIT, USER_A2, ORG_A, ADMIN);

    expect(result.created).toBe(false);
    expect(result.data.id).toBe(scoped.id);
  });

  it('updates the caller\'s own entry when it was created concurrently', async () => {
    fake.beforeEntryInsert = () => {
      if (fake.entries.length === 0) fake.entries.push(entry({ visibility: 'Private' }));
    };
    const { upsertEntryBySlug } = await loadUpsert();

    const result = await upsertEntryBySlug(EDIT, USER_A1, ORG_A, MEMBER);

    expect(result.created).toBe(false);
    expect(result.data.body_markdown).toBe('revised body');
    expect(fake.updates).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Other slug lookups
// ---------------------------------------------------------------------------

function fakeReply() {
  const reply = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      reply.statusCode = code;
      return reply;
    },
    send(payload: unknown) {
      reply.body = payload;
      return reply;
    },
  };
  return reply;
}

describe('slug reads resolve inside the caller org', () => {
  it('the read guard picks the caller org\'s entry when two orgs share a slug', async () => {
    const orgAEntry = entry({ slug: 'onboarding' });
    const orgBEntry = entry({
      slug: 'onboarding',
      organization_id: ORG_B,
      created_by: USER_B1,
      owned_by: USER_B1,
    });
    fake.entries.push(orgAEntry, orgBEntry);
    const { requireBeaconReadAccess } = await import('../src/middleware/authorize.js');

    const request = {
      id: 'req-1',
      params: { id: 'onboarding' },
      user: { id: USER_B1, org_id: ORG_B, role: 'member', is_superuser: false },
    } as unknown as Record<string, unknown>;
    const reply = fakeReply();

    await requireBeaconReadAccess()(request as never, reply as never);

    expect(reply.statusCode).toBe(200);
    expect((request.beacon as Row).id).toBe(orgBEntry.id);
  });

  it('the read guard does not show another org\'s entry to a caller in a different org', async () => {
    fake.entries.push(entry({ slug: 'onboarding' }));
    const { requireBeaconReadAccess } = await import('../src/middleware/authorize.js');

    const request = {
      id: 'req-2',
      params: { id: 'onboarding' },
      user: { id: USER_B1, org_id: ORG_B, role: 'admin', is_superuser: false },
    } as unknown as Record<string, unknown>;
    const reply = fakeReply();

    await requireBeaconReadAccess()(request as never, reply as never);

    expect(reply.statusCode).toBe(404);
    expect(request.beacon).toBeUndefined();
  });

  it('the collaboration socket check resolves a shared slug to the caller org\'s entry', async () => {
    const orgAEntry = entry({ slug: 'onboarding' });
    const orgBEntry = entry({
      slug: 'onboarding',
      organization_id: ORG_B,
      created_by: USER_B1,
      owned_by: USER_B1,
    });
    fake.entries.push(orgAEntry, orgBEntry);
    const { checkBeaconAccessForWs } = await import('../src/ws/auth.js');

    const access = await checkBeaconAccessForWs('onboarding', USER_B1, ORG_B, 'member', false);

    expect(access.hasAccess).toBe(true);
    expect(access.canEdit).toBe(true);
    expect(access.beaconId).toBe(orgBEntry.id);
  });

  it('a slug used twice in the same org still gets a suffix', async () => {
    fake.entries.push(entry({ slug: 'expense-policy', organization_id: ORG_B }));
    const { createBeacon } = await import('../src/services/beacon.service.js');

    const created = await createBeacon(
      { title: 'Expense policy', body_markdown: 'org B body' },
      USER_B1,
      ORG_B,
    );

    expect(created.slug).toMatch(/^expense-policy-[0-9a-f]{8}$/);
  });

  it('a new beacon keeps its clean slug when only another org uses it', async () => {
    fake.entries.push(entry({ slug: 'expense-policy' }));
    const { createBeacon } = await import('../src/services/beacon.service.js');

    const created = await createBeacon(
      { title: 'Expense policy', body_markdown: 'org B body' },
      USER_B1,
      ORG_B,
    );

    expect(created.slug).toBe('expense-policy');
    expect(created.organization_id).toBe(ORG_B);
  });
});

// The edit guard behind PUT / DELETE / publish / verify shares its rules with
// upsert-by-slug, so its outcomes are pinned here too.
describe('the edit guard keeps its outcomes', () => {
  async function runEditGuard(target: Row, user: Row) {
    const { requireBeaconEditAccess } = await import('../src/middleware/authorize.js');
    const request = { id: 'req-e', params: { id: target.id }, user } as unknown as Record<string, unknown>;
    const reply = fakeReply();
    await requireBeaconEditAccess()(request as never, reply as never);
    return { reply, request };
  }

  it('lets an org admin edit another member\'s entry', async () => {
    const target = entry();
    fake.entries.push(target);
    const { reply, request } = await runEditGuard(target, {
      id: USER_A2,
      org_id: ORG_A,
      role: 'admin',
      is_superuser: false,
    });
    expect(reply.statusCode).toBe(200);
    expect((request.beacon as Row).id).toBe(target.id);
  });

  it('lets a member edit their own entry', async () => {
    const target = entry();
    fake.entries.push(target);
    const { reply } = await runEditGuard(target, {
      id: USER_A1,
      org_id: ORG_A,
      role: 'member',
      is_superuser: false,
    });
    expect(reply.statusCode).toBe(200);
  });

  it('refuses a member editing another user\'s entry with 403', async () => {
    const target = entry();
    fake.entries.push(target);
    const { reply } = await runEditGuard(target, {
      id: USER_A2,
      org_id: ORG_A,
      role: 'member',
      is_superuser: false,
    });
    expect(reply.statusCode).toBe(403);
  });

  it('answers 404 to an admin outside the project of a project-scoped entry', async () => {
    const target = entry({ project_id: PROJECT_A });
    fake.entries.push(target);
    const { reply } = await runEditGuard(target, {
      id: USER_A2,
      org_id: ORG_A,
      role: 'admin',
      is_superuser: false,
    });
    expect(reply.statusCode).toBe(404);
  });

  it('answers 404 to a caller in another org', async () => {
    const target = entry();
    fake.entries.push(target);
    const { reply, request } = await runEditGuard(target, {
      id: USER_B1,
      org_id: ORG_B,
      role: 'owner',
      is_superuser: false,
    });
    expect(reply.statusCode).toBe(404);
    expect(request.beacon).toBeUndefined();
  });
});
