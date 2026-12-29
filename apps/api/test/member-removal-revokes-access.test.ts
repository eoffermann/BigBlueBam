import { describe, it, expect, vi, beforeEach } from 'vitest';

// Removing a member from an org removes everything that granted them access
// there: the org-scope role, their project and Banter channel memberships in
// the org, their API keys pinned to the org and the sessions acting in it.
// When their home org (users.org_id) was the removed org and they still
// belong to another org, the home org moves to that org.

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', SESSION_TTL_SECONDS: 604800 },
}));

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-db-mock.js');
  return { db: m.db, connection: { end: vi.fn() } };
});

vi.mock('../src/lib/cache.js', () => ({
  cacheGetOrSet: vi.fn(async (_k: string, _t: number, fn: () => unknown) => fn()),
  cacheInvalidate: vi.fn(async () => {}),
  CACHE_KEYS: new Proxy({}, { get: () => () => 'k' }),
}));

import { reset, state } from './helpers/table-db-mock.js';
import * as orgService from '../src/services/org.service.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONTRACTOR = 'c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0';

function touched(op: 'delete' | 'update', table: string) {
  return state.calls.filter((c) => c.op === op && c.table === table);
}

describe('removing a member revokes their access to the org', () => {
  let otherMemberships: unknown[];

  beforeEach(() => {
    otherMemberships = [];
    let membershipSelects = 0;
    reset((call) => {
      if (call.op === 'select' && call.table === 'organization_memberships') {
        // First read: the target's membership (role lookup); later reads:
        // what is left after the delete.
        membershipSelects += 1;
        return membershipSelects === 1
          ? [{ id: 'om1', user_id: CONTRACTOR, org_id: ORG_A }]
          : otherMemberships;
      }
      if (call.op === 'select' && call.table === 'account_group_memberships') {
        return [{ legacy_role: 'admin' }];
      }
      if (call.op === 'delete' && call.table === 'organization_memberships') {
        return [{ id: 'om1', user_id: CONTRACTOR, org_id: ORG_A, is_default: true }];
      }
      if (call.table === 'projects') return [{ id: 'p1' }];
      return [];
    });
  });

  it('removes the role, project and channel memberships, org API keys and sessions', async () => {
    const res = await orgService.removeMember(ORG_A, CONTRACTOR, {
      callerRole: 'owner',
      callerIsSuperuser: false,
    });
    expect(res).not.toBeNull();

    expect(touched('delete', 'account_group_memberships').length).toBeGreaterThan(0);
    expect(touched('delete', 'project_memberships').length).toBeGreaterThan(0);
    expect(touched('delete', 'sessions').length).toBeGreaterThan(0);

    const keyDeletes = touched('delete', 'api_keys');
    expect(keyDeletes.length).toBe(1);
    expect(keyDeletes[0]!.whereText).toContain(ORG_A);
    expect(keyDeletes[0]!.whereText).toContain(CONTRACTOR);

    const channelCleanup = state.calls.find(
      (c) => c.op === 'execute' && (c.sqlText ?? '').includes('banter_channel_memberships'),
    );
    expect(channelCleanup?.sqlText).toContain(ORG_A);
  });

  it('keeps the member in their other org and moves their home org there', async () => {
    otherMemberships = [{ org_id: ORG_B, is_default: false, joined_at: new Date(0) }];
    const res = await orgService.removeMember(ORG_A, CONTRACTOR, {
      callerRole: 'owner',
      callerIsSuperuser: false,
    });
    expect(res).not.toBeNull();

    // Only the removed org's membership row is deleted.
    const omDeletes = touched('delete', 'organization_memberships');
    expect(omDeletes).toHaveLength(1);
    expect(omDeletes[0]!.whereText).toContain(ORG_A);

    // ORG_B becomes the default membership and the home org.
    const omUpdates = touched('update', 'organization_memberships');
    expect(omUpdates.some((c) => (c.set as { is_default?: boolean })?.is_default === true)).toBe(true);
    expect(omUpdates[0]!.whereText).toContain(ORG_B);
    const userUpdates = touched('update', 'users');
    expect(userUpdates).toHaveLength(1);
    expect((userUpdates[0]!.set as { org_id?: string }).org_id).toBe(ORG_B);
    expect(userUpdates[0]!.whereText).toContain(ORG_A);
  });
});
