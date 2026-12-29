import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// The disable record (disabled_at, disabled_by) must describe the disable in
// force. Turning off an account that is already off keeps the record unless
// the caller is a SuperUser, so a SuperUser's disable stays one and only a
// SuperUser can lift it.

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: m.testEnv };
});

import { resetMockDb, setRows, writes, type Call } from './helpers/table-mock-db.js';
import { disableAccountValues } from '../src/services/account-disable.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CALLER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TARGET = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const PLATFORM_ADMIN = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const dialect = new PgDialect();
const render = (v: unknown) => dialect.sqlToQuery(v as SQL);

function user(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    org_id: ORG_A,
    email: `${id.slice(0, 4)}@example.test`,
    display_name: id.slice(0, 4),
    is_active: true,
    is_superuser: false,
    disabled_at: null,
    disabled_by: null,
    ...extra,
  };
}

function seed() {
  const users = [
    user(CALLER),
    user(TARGET, { is_active: false, disabled_at: new Date(), disabled_by: PLATFORM_ADMIN }),
    user(PLATFORM_ADMIN, { is_superuser: true }),
  ];
  const memberships = [
    { user_id: CALLER, org_id: ORG_A },
    { user_id: TARGET, org_id: ORG_A },
  ];
  const roles = [
    { user_id: CALLER, org_id: ORG_A, role: 'owner' },
    { user_id: TARGET, org_id: ORG_A, role: 'member' },
  ];
  const ids = (call: Call) => call.params.filter((p): p is string => typeof p === 'string');
  setRows('users', (call) => users.filter((u) => ids(call).includes(u.id)));
  setRows('organization_memberships', (call) =>
    memberships
      .filter((m) => ids(call).includes(m.user_id))
      .map((m) => ({ id: `m-${m.user_id}`, version: 1, ...m })),
  );
  setRows('account_group_memberships', (call) =>
    roles
      .filter((r) => ids(call).includes(r.user_id))
      .map((r) => ({
        user_id: r.user_id,
        scope_id: r.org_id,
        legacy_role: r.role,
        org_id: r.role === 'owner' || r.role === 'admin' ? r.org_id : undefined,
      })),
  );
}

beforeEach(() => resetMockDb());

describe('disableAccountValues', () => {
  it('keeps the existing disable record when an org admin turns off an account that is already off', () => {
    const v = disableAccountValues({ callerUserId: CALLER, callerIsSuperuser: false });
    expect(v.is_active).toBe(false);
    const by = render(v.disabled_by);
    expect(by.sql).toContain('CASE WHEN "users"."is_active" THEN');
    expect(by.sql).toContain('ELSE COALESCE("users"."disabled_by"');
    expect(by.params).toContain(CALLER);
    const at = render(v.disabled_at);
    expect(at.sql).toContain('ELSE COALESCE("users"."disabled_at", now())');
  });

  it('writes a fresh record for a SuperUser caller', () => {
    const v = disableAccountValues({ callerUserId: PLATFORM_ADMIN, callerIsSuperuser: true });
    expect(v.disabled_by).toBe(PLATFORM_ADMIN);
    expect(v.disabled_at).toBeInstanceOf(Date);
  });
});

describe('setMemberActive keeps a SuperUser disable in force', () => {
  it('does not record the org admin as the disabler of an account a SuperUser disabled', async () => {
    seed();
    const svc = await import('../src/services/org.service.js');
    await svc.setMemberActive(ORG_A, TARGET, false, {
      callerUserId: CALLER,
      callerRole: 'owner',
      callerIsSuperuser: false,
    });
    const userWrites = writes('update', 'users');
    expect(userWrites).toHaveLength(1);
    const set = userWrites[0]!.set!;
    expect(set.disabled_by).not.toBe(CALLER);
    expect(render(set.disabled_by).sql).toContain('COALESCE("users"."disabled_by"');
  });

  it('still refuses the org admin re-enable afterwards', async () => {
    seed();
    const svc = await import('../src/services/org.service.js');
    await expect(
      svc.setMemberActive(ORG_A, TARGET, true, {
        callerUserId: CALLER,
        callerRole: 'owner',
        callerIsSuperuser: false,
      }),
    ).rejects.toBeInstanceOf(svc.SuperuserDisableLockedError);
    expect(writes('update', 'users')).toHaveLength(0);
  });
});
