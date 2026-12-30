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
  users,
} from '../db/schema/index.js';
import { projectMemberships } from '../db/schema/project-memberships.js';
import { projects } from '../db/schema/projects.js';
import {
  BUILTIN_ADMIN_GROUP_ID,
  PROJECT_ADMIN_GROUP_ID,
  isLiveOrgMember,
  projectAdminDefaults,
  projectAdminMemberships,
} from '../lib/permission-scope.js';

/**
 * Stored group ids whose defaults a context needs. The project-admin
 * group is not a stored group: its defaults come from the built-in Admin
 * group, so Admin is loaded in its place.
 */
export function groupIdsToLoad(memberships: readonly { group_id: string }[]): string[] {
  const ids = new Set<string>();
  for (const m of memberships) {
    ids.add(m.group_id === PROJECT_ADMIN_GROUP_ID ? BUILTIN_ADMIN_GROUP_ID : m.group_id);
  }
  return [...ids];
}

/** group_defaults map for the resolver, including project-admin entries. */
export function buildGroupDefaults(
  defaultRows: readonly { group_id: string; permission_id: string; granted: boolean }[],
): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const d of defaultRows) out.set(`${d.group_id}:${d.permission_id}`, d.granted);
  for (const [key, granted] of projectAdminDefaults(defaultRows)) out.set(key, granted);
  return out;
}

/**
 * Project-scope Admin memberships for the projects in `orgId` that the
 * user administers (project_memberships.role = 'admin'). Only queried for
 * live org Members; see lib/permission-scope.ts for the rules.
 */
export async function loadProjectAdminMemberships(
  userId: string,
  orgId: string | null | undefined,
  memberships: readonly { group_id: string; scope_type: string; scope_id: string | null; detached_at: unknown }[],
  overrides: readonly { scope_type: string; scope_id: string | null; granted: boolean }[] = [],
): Promise<{ group_id: string; scope_type: 'project'; scope_id: string; detached_at: null }[]> {
  if (!orgId || !isLiveOrgMember(memberships, orgId)) return [];
  let rows: { project_id: string }[];
  try {
    rows = await db
      .select({ project_id: projectMemberships.project_id })
      .from(projectMemberships)
      .innerJoin(projects, eq(projects.id, projectMemberships.project_id))
      .where(
        and(
          eq(projectMemberships.user_id, userId),
          eq(projectMemberships.role, 'admin'),
          eq(projects.org_id, orgId),
        ),
      );
  } catch (err) {
    // Project admin roles only add grants. If the lookup fails, resolve
    // from the org-level memberships alone rather than failing every
    // permission check (and, for satellites, every dual-read call).
    serviceLogger?.warn({ err, userId, orgId }, 'project admin lookup failed; continuing without project-admin rows');
    return [];
  }
  return projectAdminMemberships(
    memberships,
    orgId,
    rows.map((r) => r.project_id),
    overrides,
  );
}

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
let serviceLogger: { warn: (obj: unknown, msg?: string) => void } | undefined;

export function bindPermissionsCache(redis: RedisLike | null, logger?: { warn: (obj: unknown, msg?: string) => void }) {
  cache = new PermissionsCache(redis, logger);
  serviceLogger = logger;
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

  // 2. Per-account overrides at every scope this user has a membership at.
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

  // 3. Project admin roles. A Member who administers a project gets the
  //    built-in Admin group at that project's scope (see
  //    lib/permission-scope.ts), so project-admin actions resolve allow in
  //    that project only.
  const projectAdminRows = await loadProjectAdminMemberships(user.id, orgId, memberships, overrides);
  memberships.push(...projectAdminRows);

  // 3b. Defaults for every group the user is in. The project-admin group
  //     is not stored; its defaults derive from the built-in Admin group.
  const groupIds = groupIdsToLoad(memberships);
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

  const groupDefaults = buildGroupDefaults(defaultRows);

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
 * Keep a project in the scope only when it belongs to the scope's org. A
 * project-scope membership on a project in another org must not decide a
 * check for a call that runs in this org. With no org in the scope there is
 * nothing to compare against, so the scope is returned unchanged.
 */
export async function scopeWithinOrg(scope: PermissionScope): Promise<PermissionScope> {
  if (!scope.project_id || !scope.org_id) return scope;
  const [project] = await db
    .select({ org_id: projects.org_id })
    .from(projects)
    .where(eq(projects.id, scope.project_id))
    .limit(1);
  if (project && project.org_id === scope.org_id) return scope;
  return { ...scope, project_id: null };
}

/**
 * Builds a PermissionContext for a user id, for callers that act on a
 * user's behalf without that user's request (the internal dual-read
 * endpoint, internal sync routes). Queries the same tables as
 * loadPermissionContext but skips its request-bound cache. `apiKeyScope`
 * is the scope of the API key the original request used (null for a
 * session), so the resolver applies the key ceiling to satellite checks the
 * same way it does inside the api.
 */
export async function loadPermissionContextForUser(
  userId: string,
  scope: PermissionScope,
  apiKeyScope: 'read' | 'read_write' | 'admin' | null = null,
): Promise<PermissionContext | null> {
  const [user] = await db
    .select({
      id: users.id,
      is_superuser: users.is_superuser,
      kind: users.kind,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) return null;

  // Built-in roles live on org-scope memberships, so the caller's org must
  // be in the scope for any role-based grant to apply. With org_id null only
  // global memberships (and project memberships) are loaded.
  const orgId = scope.org_id ?? null;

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
        eq(accountGroupMemberships.user_id, userId),
        or(
          eq(accountGroupMemberships.scope_type, 'global'),
          and(
            eq(accountGroupMemberships.scope_type, 'org'),
            orgId
              ? eq(accountGroupMemberships.scope_id, orgId)
              : isNull(accountGroupMemberships.scope_id),
          ),
          eq(accountGroupMemberships.scope_type, 'project'),
        ),
      ),
    );

  const overrides = await db
    .select({
      scope_type: accountPermissions.scope_type,
      scope_id: accountPermissions.scope_id,
      permission_id: accountPermissions.permission_id,
      granted: accountPermissions.granted,
      is_snapshot: accountPermissions.is_snapshot,
    })
    .from(accountPermissions)
    .where(eq(accountPermissions.user_id, userId));

  // Project admin roles count the same way as in the request loader.
  memberships.push(...(await loadProjectAdminMemberships(userId, orgId, memberships, overrides)));

  const groupIds = groupIdsToLoad(memberships);
  const defaults = groupIds.length
    ? await db
        .select({
          group_id: permissionGroupDefaults.group_id,
          permission_id: permissionGroupDefaults.permission_id,
          granted: permissionGroupDefaults.granted,
        })
        .from(permissionGroupDefaults)
        .where(inArray(permissionGroupDefaults.group_id, groupIds))
    : [];

  let agentPolicy: PermissionContext['agent_policy'];
  if (user.kind === 'agent' || user.kind === 'service') {
    const [policy] = await db
      .select({
        enabled: agentPolicies.enabled,
        allowed_tools: agentPolicies.allowed_tools,
      })
      .from(agentPolicies)
      .where(eq(agentPolicies.agent_user_id, userId))
      .limit(1);
    agentPolicy = policy
      ? { enabled: policy.enabled, allowed_tools: policy.allowed_tools }
      : { enabled: false, allowed_tools: [] };
  }

  return {
    subject: {
      id: user.id,
      is_superuser: user.is_superuser,
      kind: user.kind as 'human' | 'agent' | 'service',
      api_key_scope: apiKeyScope,
    },
    memberships: memberships.map((m) => ({
      group_id: m.group_id,
      scope_type: m.scope_type as 'global' | 'org' | 'project',
      scope_id: m.scope_id,
      detached_at: m.detached_at?.toISOString() ?? null,
    })),
    account_overrides: overrides.map((o) => ({
      scope_type: o.scope_type as 'global' | 'org' | 'project',
      scope_id: o.scope_id,
      permission_id: o.permission_id,
      granted: o.granted,
      is_snapshot: o.is_snapshot,
    })),
    group_defaults: buildGroupDefaults(defaults),
    agent_policy: agentPolicy,
  };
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
    keys.push(
      CACHE_KEYS.context(userId, o),
      matrixCacheKey(userId, o, 'su'),
      matrixCacheKey(userId, o, 'std'),
    );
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

/**
 * Cache key for the materialized per-(user, org) permission matrix. The
 * variant is the request's EFFECTIVE SuperUser flag: the same account gets a
 * different matrix on a web session ('su') than on a device session, where
 * SuperUser powers are stripped ('std'), so the two must not share an entry.
 */
export function matrixCacheKey(userId: string, orgId: string, variant: 'su' | 'std'): string {
  return `perms:matrix:${userId}:${orgId}:${variant}`;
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
    is_superuser?: boolean;
  } }).user;
  if (!user) return null;

  const orgId = user.active_org_id ?? '';
  const cacheKey = matrixCacheKey(user.id, orgId || 'global', user.is_superuser ? 'su' : 'std');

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
