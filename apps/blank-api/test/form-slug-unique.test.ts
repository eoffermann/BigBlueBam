import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getTableName } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

// The public link /forms/<slug> resolves a form by slug alone, so a slug may
// belong to only one form across every org (drafts included, so nobody can
// take a slug before its owner publishes). Creating or renaming a form to a
// slug another org already uses is refused (409); migration 0416 adds the
// global unique index on blank_forms(slug).

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const USER_B = '00000000-0000-4000-8000-0000000000b1';

const dialect = new PgDialect();

type FormRow = { id: string; organization_id: string; slug: string; name: string; status: string };

const h = vi.hoisted(() => ({
  forms: [] as FormRow[],
  inserted: [] as Array<Record<string, unknown>>,
  updated: [] as Array<Record<string, unknown>>,
  insertError: null as unknown,
}));

/** blank_forms rows that satisfy a WHERE of eq / ne on id, organization_id, slug. */
function matchingForms(where: unknown): FormRow[] {
  if (!where) return h.forms;
  const q = dialect.sqlToQuery(where as never);
  const parts = q.sql.split(/\s+and\s+/i);
  const excluded = new Set<unknown>();
  const required: unknown[] = [];
  let p = 0;
  for (const part of parts) {
    const n = (part.match(/\$\d+/g) ?? []).length;
    for (let i = 0; i < n; i++) {
      const v = q.params[p++];
      if (part.includes('<>')) excluded.add(v);
      else required.push(v);
    }
  }
  return h.forms.filter(
    (r) =>
      !excluded.has(r.id) &&
      required.every((v) => v === r.id || v === r.organization_id || v === r.slug),
  );
}

vi.mock('../src/db/index.js', () => {
  function selectChain(fields?: Record<string, unknown>) {
    let table = '';
    let where: unknown = null;
    const chain: Record<string, unknown> = {};
    chain.from = (t: unknown) => {
      table = getTableName(t as never);
      return chain;
    };
    chain.where = (w: unknown) => {
      where = w;
      return chain;
    };
    for (const m of ['limit', 'orderBy', 'groupBy']) chain[m] = () => chain;
    chain.then = (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) => {
      let rows: unknown[] = [];
      if (table === 'blank_forms') rows = matchingForms(where);
      else if (fields && 'count' in fields) rows = [{ count: 0 }];
      return Promise.resolve(rows).then(ok, err);
    };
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
      const row = { id: 'new-form', ...values } as unknown as FormRow;
      h.forms.push(row);
      return [row];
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
      return [{ id: 'form-b', ...set }];
    };
    return chain;
  }
  return {
    db: { select: vi.fn(selectChain), insert: vi.fn(insertChain), update: vi.fn(updateChain) },
    readDb: { execute: vi.fn() },
    connection: { end: vi.fn() },
    readConnection: { end: vi.fn() },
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
    COOKIE_SECURE: false,
    PUBLIC_FORM_RATE_LIMIT: 10,
    PUBLIC_FORM_RATE_WINDOW_MS: 3600000,
  },
}));

import { createForm, updateForm } from '../src/services/form.service.js';

beforeEach(() => {
  h.forms = [];
  h.inserted = [];
  h.updated = [];
  h.insertError = null;
});

describe('form slugs are unique across orgs', () => {
  it('refuses a slug another org already uses, even for an unpublished form', async () => {
    h.forms = [{ id: 'form-a', organization_id: ORG_A, slug: 'contact', name: 'Contact', status: 'draft' }];
    await expect(createForm({ name: 'Contact us', slug: 'contact' }, ORG_B, USER_B)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(h.inserted).toHaveLength(0);
  });

  it('creates a form with a slug nobody uses', async () => {
    h.forms = [{ id: 'form-a', organization_id: ORG_A, slug: 'contact', name: 'Contact', status: 'published' }];
    const form = await createForm({ name: 'Acme contact', slug: 'acme-contact' }, ORG_B, USER_B);
    expect(form.slug).toBe('acme-contact');
    expect(h.inserted).toHaveLength(1);
  });

  it('answers 409 when a concurrent create wins the slug (unique index)', async () => {
    h.insertError = Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint_name: 'blank_forms_slug_key',
    });
    await expect(createForm({ name: 'Race', slug: 'race' }, ORG_B, USER_B)).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it('refuses renaming a form to a slug another org uses', async () => {
    h.forms = [
      { id: 'form-a', organization_id: ORG_A, slug: 'contact', name: 'Contact', status: 'published' },
      { id: 'form-b', organization_id: ORG_B, slug: 'acme-contact', name: 'Acme', status: 'draft' },
    ];
    await expect(updateForm('form-b', ORG_B, { slug: 'contact' })).rejects.toMatchObject({ statusCode: 409 });
    expect(h.updated).toHaveLength(0);
  });

  it('lets a form keep its own slug or move to a free one', async () => {
    h.forms = [
      { id: 'form-a', organization_id: ORG_A, slug: 'contact', name: 'Contact', status: 'published' },
      { id: 'form-b', organization_id: ORG_B, slug: 'acme-contact', name: 'Acme', status: 'draft' },
    ];
    await updateForm('form-b', ORG_B, { slug: 'acme-contact', name: 'Renamed' });
    await updateForm('form-b', ORG_B, { slug: 'acme-hello' });
    expect(h.updated).toHaveLength(2);
  });
});
