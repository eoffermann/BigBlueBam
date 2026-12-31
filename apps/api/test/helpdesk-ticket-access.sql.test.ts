import { describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

// notViewerOrGuestSql reads the org role as membershipOrgRole
// (@bigbluebam/shared) does: true only with an org-scope group row whose
// group is a custom group (counts as member) or a built-in group other than
// Viewer and Guest. A membership with no group row counts as guest, so it is
// false. The database-backed cases are in helpdesk-ticket-visibility.db.test.ts.

vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));

import { notViewerOrGuestSql } from '../src/services/helpdesk-ticket-access.js';

const USER = '81818181-8181-4181-8181-818181818181';
const ORG = '82828282-8282-4282-8282-828282828282';

describe('notViewerOrGuestSql', () => {
  const q = new PgDialect().sqlToQuery(notViewerOrGuestSql(USER, sql`${ORG}`));
  const text = q.sql.replace(/\s+/g, ' ').trim();

  it('requires an org-scope group row (no row is a guest)', () => {
    expect(text.startsWith('EXISTS (')).toBe(true);
    expect(text).toContain("fagm.scope_type = 'org'");
    expect(q.params).toEqual([USER, ORG]);
  });

  it('admits a custom group and every built-in group but Viewer and Guest', () => {
    expect(text).toContain("(fpg.legacy_role IS NULL OR fpg.legacy_role NOT IN ('viewer', 'guest'))");
  });
});
