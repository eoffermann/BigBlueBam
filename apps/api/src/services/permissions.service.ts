// Real PermissionContext loader for the @bigbluebam/permissions resolver.
// Wave B replaces the stub from apps/api/src/plugins/permissions.ts; the
// resolver now has actual data to chew on. Decisions are still advisory
// in mode='warn' (the legacy gate is canonical until Wave C flips to 'on').

import { eq, and, isNull, or, inArray, sql, type SQL } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import type {
  AccountGroupMembership,
  AccountPermissionRow,
  PermissionContext,
  PermissionScope,
} from '@bigbluebam/permissions';
import {
  PermissionsCache,
  CACHE_KEYS,
  DEFAULT_TTL_SECONDS,
  PERMISSIONS,
  can,
} from '@bigbluebam/permissions';

import { db } from '../db/index.js';
import {
  accountGroupMemberships,
  accountPermissions,
  agentPolicies,
  permissionGroupDefaults,
} from '../db/schema/index.js';

interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(keys: readonly string[]): Promise<void>;
  publish?(channel: string, message: string): Promise<void>;
  subscribe?(channel: string, handler: (message: string) => void): Promise<void>;
}

/**
 * Module-level cache. The Redis client is wired in by
 * apps/api/src/plugins/permissions.ts after the redis plugin loads.
 * Falls back to an in-process Map when redis is unavailable.
 */
let cache: PermissionsCache | null = null;

export function bindPermissionsCache(redis: RedisLike | null, logger?: { warn: (obj: unknown, msg?: string) => void }) {
  cache = new PermissionsCache(redis, logger);
}

/**
 * Load (and cache) the PermissionContext for the current request.
 *
 * Schema queried in 3 small SELECTs (typically <2 ms total at scale):
 *   1. account_group_memberships joined to permission_groups (1 round-trip).
 *   2. permission_group_defaults for those group_ids (1 round-trip).
 *   3. account_permissions for (user, scope) (1 round-trip).
 * Plus, for service/agent users, agent_policies (1 round-trip).
 *
 * Cached at the (user_id, org_id) granularity for 5 minutes. Invalidation
 * fires from the Redis pubsub listener registered alongside the redis
 * plugin (perms:invalidate:user:{id} clears the user's entry).
 */
export async function loadPermissionContext(
  request: FastifyRequest,
): Promise<PermissionContext | null> {
  const user = (request as unknown as { user?: {
    id: string;
    is_superuser: boolean;
    kind: 'human' | 'agent' | 'service';
    api_key_scope: 'read' | 'read_write' | 'admin' | null;
    active_org_id?: string;
  } }).user;
  if (!user) return null;

  const orgId = user.active_org_id ?? '';
  const cacheKey = CACHE_KEYS.context(user.id, orgId || 'global');

  if (cache) {
    const cached = await cache.get(cacheKey);
    if (cached) {
      try {
        const parsed = JSON.parse(cached) as PermissionContextSerialized;
        return deserialize(parsed, user);
      } catch {
        // Fall through to refetch on parse error.
      }
    }
  }

  // 1. Memberships at every scope for this user. Filtered to global +
  //    current org + projects-in-current-org so we don't pull rows the
  //    resolver couldn't possibly use.
  const memberships = await db
    .select({
      group_id: accountGroupMemberships.group_id,
      scope_type: accountGroupMemberships.scope_type,
      scope_id: accountGroupMemberships.scope_id,
      detached_at: accountGroupMemberships.detached_at,
    })
    .from(accountGroupMemberships)
    .where(
      and(
        eq(accountGroupMemberships.user_id, user.id),
        or(
          eq(accountGroupMemberships.scope_type, 'global'),
          and(
            eq(accountGroupMemberships.scope_type, 'org'),
            orgId ? eq(accountGroupMemberships.scope_id, orgId) : isNull(accountGroupMemberships.scope_id),
          ),
          eq(accountGroupMemberships.scope_type, 'project'),
        ),
      ),
    );

  // 2. Defaults for every group the user is in.
  const groupIds = memberships.map((m) => m.group_id);
  const defaultRows = groupIds.length
    ? await db
        .select({
          group_id: permissionGroupDefaults.group_id,
          permission_id: permissionGroupDefaults.permission_id,
          granted: permissionGroupDefaults.granted,
        })
        .from(permissionGroupDefaults)
        .where(inArray(permissionGroupDefaults.group_id, groupIds))
    : [];

  // 3. Per-account overrides at every scope this user has a membership at.
  //    We fetch all overrides for the user; the resolver narrows by scope.
  const overrides = await db
    .select({
      scope_type: accountPermissions.scope_type,
      scope_id: accountPermissions.scope_id,
      permission_id: accountPermissions.permission_id,
      granted: accountPermissions.granted,
      is_snapshot: accountPermissions.is_snapshot,
    })
    .from(accountPermissions)
    .where(eq(accountPermissions.user_id, user.id));

  // 4. Agent policy for service/agent users.
  let agentPolicy: PermissionContext['agent_policy'] | undefined;
  if (user.kind === 'agent' || user.kind === 'service') {
    const [policy] = await db
      .select({
        enabled: agentPolicies.enabled,
        allowed_tools: agentPolicies.allowed_tools,
      })
      .from(agentPolicies)
      .where(eq(agentPolicies.agent_user_id, user.id))
      .limit(1);
    agentPolicy = policy ? { enabled: policy.enabled, allowed_tools: policy.allowed_tools } : { enabled: false, allowed_tools: [] };
  }

  const groupDefaults = new Map<string, boolean>();
  for (const d of defaultRows) {
    groupDefaults.set(`${d.group_id}:${d.permission_id}`, d.granted);
  }

  const ctx: PermissionContext = {
    subject: {
      id: user.id,
      is_superuser: user.is_superuser,
      kind: user.kind,
      api_key_scope: user.api_key_scope,
    },
    memberships: memberships.map((m): AccountGroupMembership => ({
      group_id: m.group_id,
      scope_type: m.scope_type as 'global' | 'org' | 'project',
      scope_id: m.scope_id,
      detached_at: m.detached_at?.toISOString() ?? null,
    })),
    account_overrides: overrides.map((o): AccountPermissionRow => ({
      scope_type: o.scope_type as 'global' | 'org' | 'project',
      scope_id: o.scope_id,
      permission_id: o.permission_id,
      granted: o.granted,
      is_snapshot: o.is_snapshot,
    })),
    group_defaults: groupDefaults,
    agent_policy: agentPolicy,
  };

  if (cache) {
    await cache.set(cacheKey, serialize(ctx), DEFAULT_TTL_SECONDS).catch(() => {});
  }

  return ctx;
}

/**
 * Invalidation entry point: call after writing account_permissions,
 * account_group_memberships or permission_group_defaults for a user.
 *
 * Contexts are cached per (user, active org) under
 * `perms:ctx:<user>:<org|global>`, and every cached context carries the
 * user's global and project memberships and all of their overrides. A
 * change at any scope can therefore affect the context cached for every
 * org the user can be active in, so this clears the context and matrix
 * entries for each of them (plus the no-active-org 'global' entry), not
 * only the org named by the caller. `orgId` is kept for callers that know
 * the org; it is cleared too even if the lookup below misses it.
 */
export async function invalidatePermissionsForUser(
  userId: string,
  orgId?: string,
  dbInstance: OrgLookupDb = db,
): Promise<void> {
  if (!cache) return;
  const orgKeys = new Set<string>(['global']);
  if (orgId) orgKeys.add(orgId);
  try {
    for (const id of await orgIdsForUser(userId, dbInstance)) orgKeys.add(id);
  } catch {
    // Database lookup failed: still clear what we know about; the TTL
    // covers anything missed.
  }
  const keys: string[] = [];
  for (const o of orgKeys) {
    keys.push(CACHE_KEYS.context(userId, o), matrixCacheKey(userId, o));
  }
  await cache.del(keys).catch(() => {});
}

/** Invalidate several users at once (group default edits, bulk changes). */
export async function invalidatePermissionsForUsers(userIds: Iterable<string>): Promise<void> {
  for (const id of new Set(userIds)) {
    await invalidatePermissionsForUser(id);
  }
}

/** How long after a write the cache is cleared a second time. */
export const POST_COMMIT_REINVALIDATE_MS = 1500;

/**
 * Anything that can run the org lookup: the pool, or the caller's open
 * transaction (so the lookup reuses the connection the caller already
 * holds instead of taking a second one from the pool, and sees the
 * caller's uncommitted rows).
 */
export type OrgLookupDb = { execute: (query: SQL) => PromiseLike<unknown> };

/**
 * Invalidate now and once more shortly after. For writes made inside a
 * transaction: the transaction commits after this returns, and a request
 * that reloads the context between the first delete and the commit would
 * cache the old state. The second delete removes that entry.
 *
 * Pass the transaction as `dbInstance` when calling from inside one; the
 * immediate pass then runs on that transaction's connection. The delayed
 * pass is a backstop: call sites that own the transaction should also
 * call invalidatePermissionsForUser once it has committed.
 */
export async function invalidatePermissionsAfterWrite(
  userId: string,
  orgId?: string,
  dbInstance: OrgLookupDb = db,
): Promise<void> {
  if (!cache) return;
  const timer = setTimeout(() => {
    void invalidatePermissionsForUser(userId, orgId).catch(() => {});
  }, POST_COMMIT_REINVALIDATE_MS);
  (timer as { unref?: () => void }).unref?.();
  await invalidatePermissionsForUser(userId, orgId, dbInstance);
}

/**
 * Every org a user can be active in: org memberships, org-scope group
 * memberships, and the legacy users.org_id home org.
 */
async function orgIdsForUser(userId: string, dbInstance: OrgLookupDb = db): Promise<string[]> {
  const rows = (await dbInstance.execute(sql`
    SELECT org_id::text AS org_id FROM organization_memberships WHERE user_id = ${userId}
    UNION
    SELECT scope_id::text AS org_id FROM account_group_memberships
      WHERE user_id = ${userId} AND scope_type = 'org' AND scope_id IS NOT NULL
    UNION
    SELECT org_id::text AS org_id FROM users WHERE id = ${userId} AND org_id IS NOT NULL
  `)) as unknown as Array<{ org_id: string | null }>;
  const out: string[] = [];
  for (const r of Array.from(rows ?? [])) {
    if (r?.org_id) out.push(r.org_id);
  }
  return out;
}

/** Cache key for the materialized per-(user, org) permission matrix. */
function matrixCacheKey(userId: string, orgId: string): string {
  return `perms:matrix:${userId}:${orgId}`;
}

/**
 * Build the full permission-matrix payload served on `/auth/me`. For every
 * permission in the codegen catalog, run the resolver against the user's
 * loaded context and emit `{ [id]: true|false }`. SuperUsers and the
 * always-permitted core short-circuit to ALLOW; the catalog has
 * ~1047 entries, so this is a ~1 ms in-memory walk after the context loads.
 *
 * Cached at `perms:matrix:<user_id>:<org_id>` for DEFAULT_TTL_SECONDS so
 * repeat `/auth/me` hits (e.g. tab switches, websocket reconnects, refetch
 * on focus) skip the resolver loop entirely. Invalidated alongside the
 * PermissionContext cache by `invalidatePermissionsForUser`.
 *
 * Returns `null` only when the request has no authenticated user (the route
 * handler is responsible for short-circuiting before then).
 */
export async function computePermissionMatrix(
  request: FastifyRequest,
): Promise<Record<string, boolean> | null> {
  const user = (request as unknown as { user?: {
    id: string;
    active_org_id?: string;
  } }).user;
  if (!user) return null;

  const orgId = user.active_org_id ?? '';
  const cacheKey = matrixCacheKey(user.id, orgId || 'global');

  if (cache) {
    const cached = await cache.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached) as Record<string, boolean>;
      } catch {
        // Fall through on parse error.
      }
    }
  }

  const ctx = await loadPermissionContext(request);
  if (!ctx) return null;

  // Project_id isn't part of the matrix — checks that need a project
  // scope make a one-shot RPC client-side via /v1/permissions/check.
  // The matrix answers the org-or-global question only, which is what
  // the ~100 inline frontend gates actually check today.
  const scope: PermissionScope = { org_id: orgId || null, project_id: null };

  const matrix: Record<string, boolean> = {};
  for (const meta of PERMISSIONS) {
    matrix[meta.id] = can(ctx, meta.id, scope);
  }

  if (cache) {
    await cache.set(cacheKey, JSON.stringify(matrix), DEFAULT_TTL_SECONDS).catch(() => {});
  }

  return matrix;
}

// ─────────────────────────────────────────────────────────────────────
// Serialization for Redis. Maps don't survive JSON.stringify cleanly.
// ─────────────────────────────────────────────────────────────────────
interface PermissionContextSerialized {
  memberships: AccountGroupMembership[];
  account_overrides: AccountPermissionRow[];
  group_defaults: [string, boolean][];
  agent_policy?: PermissionContext['agent_policy'];
}

function serialize(ctx: PermissionContext): string {
  const payload: PermissionContextSerialized = {
    memberships: [...ctx.memberships],
    account_overrides: [...ctx.account_overrides],
    group_defaults: Array.from(ctx.group_defaults.entries()),
    agent_policy: ctx.agent_policy,
  };
  return JSON.stringify(payload);
}

function deserialize(
  payload: PermissionContextSerialized,
  subject: { id: string; is_superuser: boolean; kind: 'human' | 'agent' | 'service'; api_key_scope: 'read' | 'read_write' | 'admin' | null },
): PermissionContext {
  return {
    subject: {
      id: subject.id,
      is_superuser: subject.is_superuser,
      kind: subject.kind,
      api_key_scope: subject.api_key_scope,
    },
    memberships: payload.memberships,
    account_overrides: payload.account_overrides,
    group_defaults: new Map(payload.group_defaults),
    agent_policy: payload.agent_policy,
  };
}
