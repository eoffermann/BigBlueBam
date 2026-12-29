import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PgDialect } from 'drizzle-orm/pg-core';

// The public link /meet/<slug> resolves a booking page by slug alone, so a
// slug may belong to only one page across every org. Creating or renaming a
// page to a slug another org already uses is refused (409), and the schema
// carries a global unique index on book_booking_pages(slug) (migration 0416).
// The db mock emulates the table: a row matches a query when every value
// bound in the WHERE clause equals one of the row's id, org or slug (or is
// the boolean/negated comparison the service adds).

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const USER_B = '00000000-0000-4000-8000-0000000000b1';

const dialect = new PgDialect();

type Row = { id: string; organization_id: string; slug: string; enabled?: boolean };

const h = vi.hoisted(() => ({
  rows: [] as Row[],
  inserted: [] as Array<Record<string, unknown>>,
  updated: [] as Array<Record<string, unknown>>,
  insertError: null as unknown,
}));

function sqlOf(where: unknown): { text: string; params: unknown[] } {
  if (!where) return { text: '', params: [] };
  const q = dialect.sqlToQuery(where as never);
  return { text: q.sql, params: q.params };
}

/** Rows that satisfy a WHERE made of eq / ne on id, organization_id, slug. */
function matching(where: unknown): Row[] {
  const { text, params } = sqlOf(where);
  // `<>` comparisons in drizzle's SQL are id exclusions (ne(id, x)).
  const excluded = new Set<unknown>();
  const parts = text.split(/\s+and\s+/i);
  let p = 0;
  const required: unknown[] = [];
  for (const part of parts) {
    const n = (part.match(/\$\d+/g) ?? []).length;
    for (let i = 0; i < n; i++) {
      const v = params[p++];
      if (part.includes('<>')) excluded.add(v);
      else required.push(v);
    }
  }
  return h.rows.filter(
    (r) =>
      !excluded.has(r.id) &&
      required.every((v) => v === r.id || v === r.organization_id || v === r.slug || v === r.enabled),
  );
}

vi.mock('../src/db/index.js', () => {
  function selectChain() {
    let where: unknown = null;
    const chain: Record<string, unknown> = {};
    chain.from = () => chain;
    chain.where = (w: unknown) => {
      where = w;
      return chain;
    };
    chain.limit = () => chain;
    chain.orderBy = () => chain;
    chain.then = (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) =>
      Promise.resolve(matching(where)).then(ok, err);
    return chain;
  }
  function insertChain() {
    const chain: Record<string, unknown> = {};
    let values: Record<string, unknown> = {};
    chain.values = (v: Record<string, unknown>) => {
      values = v;
      return chain;
    };
    chain.returning = async () => {
      if (h.insertError) throw h.insertError;
      h.inserted.push(values);
      return [{ id: 'new-page', ...values }];
    };
    return chain;
  }
  function updateChain() {
    const chain: Record<string, unknown> = {};
    let set: Record<string, unknown> = {};
    chain.set = (s: Record<string, unknown>) => {
      set = s;
      return chain;
    };
    chain.where = () => chain;
    chain.returning = async () => {
      h.updated.push(set);
      return [{ id: 'page-b', organization_id: ORG_B, ...set }];
    };
    return chain;
  }
  return {
    db: { select: vi.fn(selectChain), insert: vi.fn(insertChain), update: vi.fn(updateChain) },
    connection: { end: vi.fn() },
  };
});

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    LOG_LEVEL: 'silent',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    PUBLIC_URL: 'http://localhost',
    COOKIE_SECURE: false,
  },
}));

import { createBookingPage, updateBookingPage } from '../src/services/booking-page.service.js';

// Updates also check that the caller may manage the page; an org admin may
// manage any page, which keeps these cases about the slug rule only.
const ADMIN_EDITOR = { id: 'admin-user', canManageAny: true };

beforeEach(() => {
  h.rows = [];
  h.inserted = [];
  h.updated = [];
  h.insertError = null;
});

describe('booking-page slugs are unique across orgs', () => {
  it('refuses a slug that another org already serves at /meet/<slug>', async () => {
    h.rows = [{ id: 'page-a', organization_id: ORG_A, slug: 'sales' }];
    await expect(
      createBookingPage({ slug: 'sales', title: 'Sales call' }, ORG_B, USER_B),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(h.inserted).toHaveLength(0);
  });

  it('refuses a slug held by a disabled page of another org too', async () => {
    h.rows = [{ id: 'page-a', organization_id: ORG_A, slug: 'sales', enabled: false }];
    await expect(
      createBookingPage({ slug: 'sales', title: 'Sales call' }, ORG_B, USER_B),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it('creates a page with a slug nobody uses', async () => {
    h.rows = [{ id: 'page-a', organization_id: ORG_A, slug: 'sales' }];
    const page = await createBookingPage({ slug: 'acme-intro', title: 'Intro' }, ORG_B, USER_B);
    expect(page.slug).toBe('acme-intro');
    expect(h.inserted).toHaveLength(1);
  });

  it('answers 409 when a concurrent create wins the slug (unique index)', async () => {
    h.insertError = Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint_name: 'book_booking_pages_slug_key',
    });
    await expect(
      createBookingPage({ slug: 'race', title: 'Race' }, ORG_B, USER_B),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it('refuses renaming a page to a slug another org uses', async () => {
    h.rows = [
      { id: 'page-a', organization_id: ORG_A, slug: 'sales' },
      { id: 'page-b', organization_id: ORG_B, slug: 'acme-intro' },
    ];
    await expect(updateBookingPage('page-b', ORG_B, { slug: 'sales' }, ADMIN_EDITOR)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(h.updated).toHaveLength(0);
  });

  it('lets a page keep its own slug and rename to a free one', async () => {
    h.rows = [
      { id: 'page-a', organization_id: ORG_A, slug: 'sales' },
      { id: 'page-b', organization_id: ORG_B, slug: 'acme-intro' },
    ];
    await updateBookingPage('page-b', ORG_B, { slug: 'acme-intro', title: 'Renamed' }, ADMIN_EDITOR);
    await updateBookingPage('page-b', ORG_B, { slug: 'acme-demo' }, ADMIN_EDITOR);
    expect(h.updated).toHaveLength(2);
  });

  it('declares a global unique index on book_booking_pages.slug and blank_forms.slug', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const dir = join(here, '../../../infra/postgres/migrations');
    const sqlText = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .map((f) => readFileSync(join(dir, f), 'utf8'))
      .join('\n');
    const globalUnique = (table: string) =>
      new RegExp(
        `UNIQUE[^;]*\\b${table}\\b[^;]*\\(\\s*(?:lower\\()?\\s*slug\\s*\\)?\\s*\\)|${table}[^;]*UNIQUE\\s*\\(\\s*slug\\s*\\)`,
        'i',
      ).test(sqlText);
    expect(globalUnique('book_booking_pages')).toBe(true);
    expect(globalUnique('blank_forms')).toBe(true);
  });
});
