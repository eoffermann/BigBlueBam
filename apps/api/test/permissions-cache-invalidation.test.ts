import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { resolve } from '@bigbluebam/permissions';

// A role or grant change must reach the very next permission check. The
// context is cached per (user, active org); these tests check that the
// write paths clear the key the loader actually reads.

const USER_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const VIEWER = '44444444-4444-4444-8444-444444444444';
const MEMBER = '33333333-3333-4333-8333-333333333333';
const PERM = 'bam.task.create';

const { state } = vi.hoisted(() => ({
  state: {
    groupId: '',
    loads: 0,
    poolExecutes: 0,
  },
}));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: 'postgres://x:y@localhost:5432/z' },
}));

vi.mock('../src/db/index.js', async () => {
  const { getTableName } = await import('drizzle-orm');
  // Stand-in database holding one user with one org-scope membership.
  // Group defaults: Viewer cannot create tasks, Member can.
  const defaults: Record<string, Array<{ group_id: string; permission_id: string; granted: boolean }>> = {
    '44444444-4444-4444-8444-444444444444': [
      { group_id: '44444444-4444-4444-8444-444444444444', permission_id: 'bam.task.create', granted: false },
    ],
    '33333333-3333-4333-8333-333333333333': [
      { group_id: '33333333-3333-4333-8333-333333333333', permission_id: 'bam.task.create', granted: true },
    ],
  };
  const rowsFor = (table: unknown): unknown[] => {
    const name = getTableName(table as never);
    if (name === 'account_group_memberships') {
      state.loads += 1;
      return [
        {
          group_id: state.groupId,
          scope_type: 'org',
          scope_id: '22222222-2222-4222-8222-222222222222',
          detached_at: null,
        },
      ];
    }
    if (name === 'permission_group_defaults') return defaults[state.groupId] ?? [];
    return [];
  };
  const select = () => {
    let rows: unknown[] = [];
    const chain: Record<string, unknown> = {};
    chain.from = (table: unknown) => {
      rows = rowsFor(table);
      return chain;
    };
    for (const m of ['where', 'limit', 'innerJoin', 'leftJoin', 'orderBy']) chain[m] = () => chain;
    chain.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(res, rej);
    return chain;
  };
  const insert = () => ({
    values: (v: { group_id: string }) => ({
      onConflictDoUpdate: async (cfg: { set: { group_id: string } }) => {
        state.groupId = cfg.set.group_id ?? v.group_id;
      },
    }),
  });
  // orgIdsForUser: the user belongs to one org.
  const execute = async () => {
    state.poolExecutes += 1;
    return [{ org_id: '22222222-2222-4222-8222-222222222222' }];
  };
  return { db: { select, insert, execute }, connection: { end: vi.fn() } };
});

import {
  bindPermissionsCache,
  invalidatePermissionsAfterWrite,
  invalidatePermissionsForUser,
  loadPermissionContext,
  POST_COMMIT_REINVALIDATE_MS,
} from '../src/services/permissions.service.js';
import { setUserOrgRole } from '../src/services/role-resolver.js';

function request(): FastifyRequest {
  return {
    user: {
      id: USER_ID,
      is_superuser: false,
      kind: 'human',
      api_key_scope: null,
      active_org_id: ORG_ID,
    },
  } as unknown as FastifyRequest;
}

async function decision(): Promise<string> {
  const ctx = await loadPermissionContext(request());
  return resolve(ctx!, PERM, { org_id: ORG_ID, project_id: null }).decision;
}

describe('permission context cache invalidation', () => {
  beforeEach(() => {
    // Fresh in-process cache (no Redis) for every test.
    bindPermissionsCache(null);
    state.groupId = VIEWER;
    state.loads = 0;
    state.poolExecutes = 0;
  });

  it('a role change inside a transaction looks up the orgs on that transaction, not the pool', async () => {
    expect(await decision()).toBe('deny');
    let txExecutes = 0;
    const tx = {
      insert: () => ({
        values: (v: { group_id: string }) => ({
          onConflictDoUpdate: async (cfg: { set: { group_id: string } }) => {
            state.groupId = cfg.set.group_id ?? v.group_id;
          },
        }),
      }),
      execute: async () => {
        txExecutes += 1;
        return [{ org_id: ORG_ID }];
      },
    };
    await setUserOrgRole(USER_ID, ORG_ID, 'member', {}, tx as never);
    expect(txExecutes).toBe(1);
    expect(state.poolExecutes).toBe(0);
    expect(await decision()).toBe('allow');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('serves the cached context until something invalidates it', async () => {
    expect(await decision()).toBe('deny');
    state.groupId = MEMBER; // changed behind the cache's back
    expect(await decision()).toBe('deny');
    expect(state.loads).toBe(1);
  });

  it('a role change through setUserOrgRole is seen by the next check', async () => {
    expect(await decision()).toBe('deny');
    await setUserOrgRole(USER_ID, ORG_ID, 'member');
    expect(state.groupId).toBe(MEMBER);
    expect(await decision()).toBe('allow');
    expect(state.loads).toBe(2);
  });

  it('a role change back down is seen by the next check too', async () => {
    state.groupId = MEMBER;
    expect(await decision()).toBe('allow');
    await setUserOrgRole(USER_ID, ORG_ID, 'viewer');
    expect(await decision()).toBe('deny');
  });

  it('invalidating without an org clears the per-org cached context', async () => {
    expect(await decision()).toBe('deny');
    state.groupId = MEMBER;
    await invalidatePermissionsForUser(USER_ID);
    expect(await decision()).toBe('allow');
  });

  it('a context reloaded before the transaction commits is cleared by the follow-up pass', async () => {
    vi.useFakeTimers();
    expect(await decision()).toBe('deny');
    // First pass runs while the role write is still uncommitted...
    await invalidatePermissionsAfterWrite(USER_ID, ORG_ID);
    // ...so a request in that window caches the old role.
    expect(await decision()).toBe('deny');
    // The transaction commits.
    state.groupId = MEMBER;
    await vi.advanceTimersByTimeAsync(POST_COMMIT_REINVALIDATE_MS + 10);
    expect(await decision()).toBe('allow');
  });
});
