import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// Upsert-by-slug must never update, or hand back, a beacon owned by another
// organization. These cases use deliberately loose db mocks: two of them
// return the other org's row no matter what the WHERE clause says, so the
// service has to refuse the row itself instead of relying on the query
// filter alone.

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

// A thenable query builder that resolves to a fixed result.
function chainable(result: unknown[]) {
  const obj: any = {};
  obj.then = (resolve: Function, reject?: Function) =>
    Promise.resolve(result).then(resolve as any, reject as any);
  for (const m of [
    'from',
    'where',
    'orderBy',
    'set',
    'values',
    'innerJoin',
    'leftJoin',
    'onConflictDoUpdate',
    'onConflictDoNothing',
    'groupBy',
    'limit',
  ]) {
    obj[m] = vi.fn().mockReturnValue(obj);
  }
  obj.offset = vi.fn().mockResolvedValue(result);
  obj.returning = vi.fn().mockResolvedValue(result);
  return obj;
}

// A query builder whose result depends on the bound WHERE parameters.
const dialect = new PgDialect();
function params(cond: unknown): unknown[] {
  if (!cond) return [];
  try {
    return dialect.sqlToQuery(cond as never).params;
  } catch {
    return [];
  }
}
function whereAware(resolveRows: (where: unknown) => unknown[]) {
  const obj: Record<string, unknown> = {};
  let where: unknown;
  obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve(resolveRows(where)).then(res, rej);
  for (const m of [
    'from',
    'orderBy',
    'set',
    'values',
    'innerJoin',
    'leftJoin',
    'onConflictDoUpdate',
    'onConflictDoNothing',
    'groupBy',
    'offset',
    'limit',
  ]) {
    obj[m] = vi.fn(() => obj);
  }
  obj.where = vi.fn((c: unknown) => {
    where = c;
    return obj;
  });
  obj.returning = vi.fn(() => Promise.resolve(resolveRows(where)));
  return obj;
}

const MEMBER = { role: 'member', is_superuser: false };

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const USER_A = '00000000-0000-4000-8000-0000000000a1';
const USER_B = '00000000-0000-4000-8000-0000000000b1';

function orgAEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-0000000000e1',
    slug: 'incident-runbook',
    title: 'Incident runbook',
    summary: 'org A summary',
    body_markdown: 'org A body',
    body_html: '<p>org A body</p>',
    version: 3,
    status: 'Active',
    visibility: 'Private',
    created_by: USER_A,
    owned_by: USER_A,
    project_id: null,
    organization_id: ORG_A,
    expires_at: new Date('2027-01-01'),
    metadata: { team: 'org-a' },
    ...overrides,
  };
}

describe('upsert-by-slug and entries owned by another org', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    h.execute.mockResolvedValue({ rows: [] });
  });

  it('creates an org B entry when the slug is held only by org A', async () => {
    const existing = orgAEntry();
    // Emulated table: the slug exists only in org A. A select whose WHERE
    // carries org B's id finds nothing, any other select finds org A's row.
    h.select.mockImplementation(() =>
      whereAware((where) => (params(where).includes(ORG_B) ? [] : [existing])),
    );
    h.insert.mockImplementation(() =>
      whereAware(() => [
        { ...existing, id: '00000000-0000-4000-8000-0000000000e2', organization_id: ORG_B, version: 1 },
      ]),
    );
    h.update.mockImplementation(() => whereAware(() => [{ ...existing, version: 4 }]));

    const { upsertEntryBySlug } = await import('../src/services/entry-upsert.service.js');

    let result: { data?: { id?: string; organization_id?: string } } | undefined;
    try {
      result = await upsertEntryBySlug(
        { slug: 'incident-runbook', title: 'Runbook', body_markdown: 'org B body', visibility: 'Public' },
        USER_B,
        ORG_B,
        MEMBER,
      );
    } catch {
      // A refusal is also a correct outcome.
    }

    expect(h.update).not.toHaveBeenCalled();
    if (result?.data) {
      expect(result.data.organization_id).not.toBe(ORG_A);
      expect(result.data.id).not.toBe(existing.id);
    }
  });

  it('does not update or return org A\'s entry even if the lookup returns it', async () => {
    const existing = orgAEntry({ slug: 'salary-bands' });
    h.select.mockReturnValue(chainable([existing]));
    h.update.mockReturnValue(chainable([{ ...existing, title: 'changed', version: 4 }]));
    h.insert.mockReturnValue(chainable([]));

    const { upsertEntryBySlug } = await import('../src/services/entry-upsert.service.js');

    let result: any;
    let threw = false;
    try {
      result = await upsertEntryBySlug(
        { slug: 'salary-bands', title: 'changed', body_markdown: 'changed', visibility: 'Organization' },
        USER_B,
        ORG_B,
        MEMBER,
      );
    } catch {
      threw = true;
    }

    expect(h.update).not.toHaveBeenCalled();
    if (!threw) {
      expect(result?.data?.organization_id).not.toBe(ORG_A);
    }
  });

  it('an org B caller neither changes nor reads org A\'s entry by slug', async () => {
    const existing = orgAEntry({ slug: 'expense-policy' });
    h.select.mockReturnValue(chainable([existing]));
    h.update.mockReturnValue(chainable([{ ...existing, body_markdown: 'org B body', version: 4 }]));
    h.insert.mockReturnValue(chainable([{ id: 'ver' }]));

    const { upsertEntryBySlug } = await import('../src/services/entry-upsert.service.js');

    let result: any = null;
    let error: unknown = null;
    try {
      result = await upsertEntryBySlug(
        { slug: 'expense-policy', title: 'Expense policy', body_markdown: 'org B body' },
        USER_B,
        ORG_B,
        MEMBER,
      );
    } catch (err) {
      error = err;
    }

    expect(h.update).not.toHaveBeenCalled();
    if (result) {
      expect(result.data.organization_id).not.toBe(ORG_A);
      expect(result.data.body_markdown).not.toBe('org A body');
    } else {
      expect(error).toBeTruthy();
    }
  });
});
