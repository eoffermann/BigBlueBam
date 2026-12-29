// filterActiveOrgMembers decides who a Bring, ring or force-invite can
// reach. These tests pin the query it sends: an id counts only when the
// user is active AND holds an organization_memberships row for the org.
// The home org (users.org_id) is not membership and is never checked: a
// member removed from their home org still carries it. The db mock records the where()
// argument and drizzle's PgDialect renders it to SQL, so dropping any of
// those conditions fails here even though the mock returns canned rows.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const ORG = '00000000-0000-4000-8000-0000000000b2';
const MEMBER = '33333333-3333-4333-8333-333333333333';
const OTHER = '55555555-5555-4555-8555-555555555555';

const h = vi.hoisted(() => ({
  wheres: [] as unknown[],
  rows: [] as Array<{ id: string }>,
}));

vi.mock('../src/env.js', () => ({
  env: { REDIS_URL: 'redis://localhost:6379', NODE_ENV: 'test' },
}));

vi.mock('../src/db/index.js', () => {
  const chain: Record<string, unknown> = {};
  chain.select = () => chain;
  chain.from = () => chain;
  chain.where = (w: unknown) => {
    h.wheres.push(w);
    return chain;
  };
  // biome-ignore lint/suspicious/noThenProperty: stands in for drizzle's thenable query builder.
  chain.then = (resolve: (v: unknown[]) => void) => resolve(h.rows);
  return { db: chain, connection: { end: async () => {} } };
});

import {
  filterActiveOrgMembers,
  isActiveOrgMember,
} from '../src/services/org-membership.service.js';

function renderedWhere(index = 0): { sql: string; params: unknown[] } {
  return new PgDialect().sqlToQuery(h.wheres[index] as SQL);
}

beforeEach(() => {
  h.wheres.length = 0;
  h.rows = [];
});

describe('filterActiveOrgMembers query', () => {
  it('requires an active user who belongs to the org', async () => {
    h.rows = [{ id: MEMBER }];
    await expect(filterActiveOrgMembers(ORG, [MEMBER, OTHER])).resolves.toEqual([MEMBER]);

    expect(h.wheres).toHaveLength(1);
    const { sql, params } = renderedWhere();
    const normalized = sql.replace(/\s+/g, ' ').toLowerCase();
    expect(normalized).toContain('"users"."id" in (');
    expect(normalized).toMatch(/"users"\."is_active" = \$\d+/);
    expect(normalized).toContain('exists (select 1 from organization_memberships om_member');
    expect(normalized).toMatch(/om_member\.user_id = "users"\."id"/);
    expect(normalized).toMatch(/om_member\.org_id = \$\d+/);
    // The home org is not consulted.
    expect(normalized).not.toMatch(/"users"\."org_id"/);
    expect(params.filter((p) => p === ORG)).toHaveLength(1);
    expect(params).toContain(true);
  });

  it('never sends an id that is not a UUID to the database', async () => {
    h.rows = [{ id: MEMBER }];
    await expect(
      filterActiveOrgMembers(ORG, ['not-a-uuid', MEMBER, "x'; --", '']),
    ).resolves.toEqual([MEMBER]);
    const { params } = renderedWhere();
    expect(params).not.toContain('not-a-uuid');
    expect(params).not.toContain("x'; --");
    expect(params).toContain(MEMBER);
  });

  it('makes no query when no id is a UUID', async () => {
    await expect(filterActiveOrgMembers(ORG, ['nope', '12345'])).resolves.toEqual([]);
    await expect(isActiveOrgMember(ORG, 'nope')).resolves.toBe(false);
    expect(h.wheres).toHaveLength(0);
  });

  it('drops ids the database did not return and keeps the given order', async () => {
    h.rows = [{ id: OTHER }, { id: MEMBER }];
    await expect(filterActiveOrgMembers(ORG, [MEMBER, OTHER, MEMBER])).resolves.toEqual([
      MEMBER,
      OTHER,
    ]);
  });
});
