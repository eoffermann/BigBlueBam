import { describe, it, expect, vi, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/pg-proxy';

// Beacon slug writes must work whether or not migration 0409 (per-org slug
// key) has run yet. On Railway the migrate service and beacon-api deploy
// independently, so beacon-api can be live for a while against a database
// that still has the old global UNIQUE (slug) key. Inserts therefore use an
// ON CONFLICT clause with no target: Postgres accepts that against either
// key, while a clause naming (organization_id, slug) is rejected until the
// per-org key exists.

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

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const USER_ID = '00000000-0000-4000-8000-000000000003';
const MEMBER = { role: 'member', is_superuser: false };

function entry(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000200',
    slug: 'deploy-runbook',
    title: 'Deploy Runbook',
    summary: null,
    body_markdown: '## Steps',
    body_html: null,
    version: 1,
    status: 'Draft',
    visibility: 'Project',
    created_by: USER_ID,
    owned_by: USER_ID,
    project_id: null,
    organization_id: ORG_ID,
    expires_at: new Date('2027-07-01'),
    metadata: {},
    ...overrides,
  };
}

/**
 * Render the ON CONFLICT clause the service asked for, using the real
 * drizzle query builder (no database: toSQL() only renders).
 */
async function renderOnConflict(args: unknown[]): Promise<string> {
  const { beaconEntries } = await import('../src/db/schema/index.js');
  const offline = drizzle(async () => ({ rows: [] }));
  const query = offline
    .insert(beaconEntries)
    .values({
      slug: 's',
      title: 't',
      body_markdown: 'b',
      created_by: USER_ID,
      owned_by: USER_ID,
      organization_id: ORG_ID,
    })
    .onConflictDoNothing(...(args as []))
    .toSQL();
  const at = query.sql.toLowerCase().indexOf('on conflict');
  return at === -1 ? '' : query.sql.slice(at).toLowerCase();
}

describe('upsert-by-slug works before and after the per-org slug key exists', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    h.execute.mockResolvedValue({ rows: [] });
  });

  it('inserts with an ON CONFLICT clause that names no conflict target', async () => {
    h.select.mockReturnValueOnce(chainable([]));
    const insertChain = chainable([entry()]);
    h.insert.mockReturnValueOnce(insertChain);
    h.insert.mockReturnValueOnce(chainable([{ id: 'ver-1' }]));

    const { upsertEntryBySlug } = await import('../src/services/entry-upsert.service.js');
    const result = await upsertEntryBySlug(
      { slug: 'deploy-runbook', title: 'Deploy Runbook', body_markdown: '## Steps' },
      USER_ID,
      ORG_ID,
      MEMBER,
    );

    expect(result.created).toBe(true);
    expect(insertChain.onConflictDoNothing).toHaveBeenCalledTimes(1);
    const clause = await renderOnConflict(insertChain.onConflictDoNothing.mock.calls[0]);
    expect(clause).toMatch(/^on conflict do nothing/);
    expect(clause).not.toContain('organization_id');
  });

  it('answers 409 SLUG_UNAVAILABLE when the slug key holds a row outside the caller org', async () => {
    // Pre-check in the caller's org finds nothing, the insert hits the old
    // global key, and the re-check in the caller's org still finds nothing.
    h.select.mockReturnValueOnce(chainable([]));
    h.insert.mockReturnValueOnce(chainable([]));
    h.select.mockReturnValueOnce(chainable([]));

    const { upsertEntryBySlug } = await import('../src/services/entry-upsert.service.js');
    const err = await upsertEntryBySlug(
      { slug: 'deploy-runbook', title: 'Deploy Runbook', body_markdown: '## Steps' },
      USER_ID,
      ORG_ID,
      MEMBER,
    ).then(
      () => null,
      (e: unknown) => e as { code?: string; statusCode?: number; data?: unknown },
    );

    expect(err).toBeTruthy();
    expect(err?.code).toBe('SLUG_UNAVAILABLE');
    expect(err?.statusCode).toBe(409);
    expect(h.update).not.toHaveBeenCalled();
  });

  it('uses one message for every 409, whatever the reason', async () => {
    const { upsertEntryBySlug } = await import('../src/services/entry-upsert.service.js');
    const input = { slug: 'deploy-runbook', title: 'Deploy Runbook', body_markdown: '## Steps' };

    // Reason 1: the slug key holds a row the org lookup cannot find.
    h.select.mockReturnValueOnce(chainable([]));
    h.insert.mockReturnValueOnce(chainable([]));
    h.select.mockReturnValueOnce(chainable([]));
    const first = await upsertEntryBySlug(input, USER_ID, ORG_ID, MEMBER).catch(
      (e: Error) => e,
    );

    // Reason 2: the org has a Private entry with this slug owned by someone else.
    const other = '00000000-0000-4000-8000-0000000000ff';
    h.select.mockReturnValueOnce(
      chainable([entry({ visibility: 'Private', owned_by: other, created_by: other })]),
    );
    const second = await upsertEntryBySlug(input, USER_ID, ORG_ID, MEMBER).catch(
      (e: Error) => e,
    );

    expect((first as { statusCode?: number }).statusCode).toBe(409);
    expect((second as { statusCode?: number }).statusCode).toBe(409);
    expect((first as Error).message).toBe((second as Error).message);
  });
});

describe('POST /beacons slug choice works before and after the per-org slug key exists', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    // No expiry policies and no existing slug in the org.
    h.select.mockImplementation(() => chainable([]));
  });

  it('retries with a random suffix when the checked slug is taken at insert time', async () => {
    const first = chainable([]);
    const second = chainable([entry({ slug: 'deploy-runbook-0a1b2c3d' })]);
    h.insert
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second)
      .mockReturnValueOnce(chainable([{ id: 'ver-1' }]));

    const { createBeacon } = await import('../src/services/beacon.service.js');
    const beacon = await createBeacon(
      { title: 'Deploy Runbook', body_markdown: '## Steps' },
      USER_ID,
      ORG_ID,
    );

    expect(beacon.slug).toBe('deploy-runbook-0a1b2c3d');
    expect(first.values.mock.calls[0][0].slug).toBe('deploy-runbook');
    expect(second.values.mock.calls[0][0].slug).toMatch(/^deploy-runbook-[0-9a-f]{8}$/);
    for (const chain of [first, second]) {
      const clause = await renderOnConflict(chain.onConflictDoNothing.mock.calls[0] ?? []);
      expect(clause).toMatch(/^on conflict do nothing/);
      expect(clause).not.toContain('organization_id');
    }
    // The version row points at the inserted beacon.
    expect(h.insert).toHaveBeenCalledTimes(3);
  });

  it('gives up with a 500 after repeated slug conflicts instead of crashing', async () => {
    h.insert.mockImplementation(() => chainable([]));

    const { createBeacon } = await import('../src/services/beacon.service.js');
    const err = await createBeacon(
      { title: 'Deploy Runbook', body_markdown: '## Steps' },
      USER_ID,
      ORG_ID,
    ).then(
      () => null,
      (e: unknown) => e as { name?: string; code?: string; statusCode?: number },
    );

    expect(err?.name).toBe('BeaconError');
    expect(err?.statusCode).toBe(500);
  });
});
