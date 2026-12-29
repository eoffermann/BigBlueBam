// Internal-only endpoint for the MCP server's Wave B dual-read.
//
// The MCP register-tool wrapper needs to call the new resolver after the
// agent_policies decision is known so divergences land in the same
// telemetry table the api uses. Rather than reimplement the resolver +
// context loader inside apps/mcp-server (which would mean duplicate
// caches, a duplicate Redis subscriber, and divergence in the resolver's
// behavior), the api exposes this single endpoint and MCP just POSTs.
//
// The endpoint is gated by the INTERNAL_SERVICE_SECRET / INTERNAL_HELPDESK_SECRET
// shared secrets so only trusted in-cluster services (mcp-server, worker,
// helpdesk-api) can call it.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  resolve as resolvePermission,
  type PermissionContext,
  type PermissionScope,
} from '@bigbluebam/permissions';
import { db } from '../db/index.js';
import { eq, and, or, isNull, inArray } from 'drizzle-orm';
import {
  accountGroupMemberships,
  accountPermissions,
  agentPolicies,
  permissionGroupDefaults,
  projects,
  users,
} from '../db/schema/index.js';
import { recordDivergence } from '../services/permissions-telemetry.service.js';
import {
  buildGroupDefaults,
  groupIdsToLoad,
  loadProjectAdminMemberships,
} from '../services/permissions.service.js';
import { env } from '../env.js';

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function providedInternalSecret(request: FastifyRequest): string | null {
  const secretHeader = request.headers['x-internal-secret'];
  const tokenHeader = request.headers['x-internal-token'];
  const provided =
    (Array.isArray(secretHeader) ? secretHeader[0] : secretHeader) ??
    (Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader);
  return provided && typeof provided === 'string' ? provided : null;
}

function matchesInternalSecret(provided: string): boolean {
  const secrets = [env.INTERNAL_HELPDESK_SECRET];
  if (env.INTERNAL_SERVICE_SECRET) secrets.push(env.INTERNAL_SERVICE_SECRET);
  return secrets.some((s) => typeof s === 'string' && s.length > 0 && timingSafeStringEqual(provided, s));
}

/**
 * True when the request carries a valid internal service secret. Used to
 * exempt trusted in-cluster callers from the rate limit: internal calls
 * carry no Authorization header, so every check from one service would
 * otherwise share a single per-IP bucket, and a busy service would have
 * its permission checks refused once that bucket filled.
 */
export function hasValidInternalSecret(request: FastifyRequest): boolean {
  const provided = providedInternalSecret(request);
  return provided !== null && matchesInternalSecret(provided);
}

async function requireInternalAuth(request: FastifyRequest, reply: FastifyReply) {
  const provided = providedInternalSecret(request);
  if (!provided) {
    return reply.status(401).send({
      error: { code: 'UNAUTHORIZED', message: 'Missing internal service token' },
    });
  }
  if (!matchesInternalSecret(provided)) {
    return reply.status(401).send({
      error: { code: 'UNAUTHORIZED', message: 'Invalid internal service token' },
    });
  }
}

const dualReadBodySchema = z.object({
  user_id: z.string().uuid(),
  permission_id: z.string(),
  agent_policy_decision: z.enum(['allow', 'deny', 'unknown']).default('unknown'),
  scope: z
    .object({
      org_id: z.string().uuid().nullable().default(null),
      project_id: z.string().uuid().nullable().default(null),
    })
    .default({ org_id: null, project_id: null }),
  request_id: z.string().optional(),
  tool_name: z.string().optional(),
  // Satellite route context (sent by @bigbluebam/permissions'
  // httpPermissionsPlugin). Optional so older callers keep working.
  route_method: z.string().max(16).nullish(),
  route_path: z.string().max(512).nullish(),
  source: z.string().max(64).nullish(),
});

/**
<<<<<<< HEAD
 * Keep a project in the scope only when it belongs to the scope's org. A
 * project-scope membership on a project in another org must not decide a
 * check for a call that runs in this org. With no org in the scope there is
 * nothing to compare against, so the scope is returned unchanged.
 */
async function scopeWithinOrg(scope: PermissionScope): Promise<PermissionScope> {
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
 * Route columns for the divergence row.
 *  - MCP tool checks:    method 'MCP', path 'tool:<tool_name>'.
 *  - Satellite routes:   method 'GET' etc., path '<service>:<route path>'
 *                        (for example 'banter-api:/v1/channels/:id').
 *  - Older satellites that send no route: method 'MCP', path NULL.
 */
export function divergenceRouteColumns(body: {
  tool_name?: string;
  route_method?: string | null;
  route_path?: string | null;
  source?: string | null;
}): { route_method: string; route_path: string | null } {
  if (body.tool_name) return { route_method: 'MCP', route_path: `tool:${body.tool_name}` };
  if (body.route_method || body.route_path) {
    const service = body.source || 'satellite';
    return {
      route_method: body.route_method || 'UNKNOWN',
      route_path: body.route_path ? `${service}:${body.route_path}` : `${service}:`,
    };
  }
  return { route_method: 'MCP', route_path: null };
}

/**
 * Builds a PermissionContext for a given user_id by querying the same
 * tables apps/api/src/services/permissions.service.ts does, but bypasses
 * its request-bound cache (this endpoint is called by service accounts
 * that don't have a Fastify request scope). The api's main resolution
 * path stays unaffected.
 */
async function buildContextForUser(userId: string, scope: PermissionScope): Promise<PermissionContext | null> {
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

  // Project admin roles count the same way as in the api's own loader.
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

  const groupDefaults = buildGroupDefaults(defaults);

  return {
    subject: {
      id: user.id,
      is_superuser: user.is_superuser,
      kind: user.kind as 'human' | 'agent' | 'service',
      api_key_scope: null,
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
    group_defaults: groupDefaults,
    agent_policy: agentPolicy,
  };
}

export default async function internalPermissionsRoutes(fastify: FastifyInstance) {
  fastify.post(
    '/internal/permissions/dual-read',
    {
      preHandler: requireInternalAuth,
      // Callers presenting a valid internal secret are not rate limited
      // (see hasValidInternalSecret). The ceiling still applies to anything
      // else that reaches this route.
      config: {
        rateLimit: {
          max: 10000,
          timeWindow: '1 minute',
          allowList: (req: FastifyRequest) => hasValidInternalSecret(req),
        },
      },
    },
    async (request, reply) => {
      const parsed = dualReadBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid dual-read body',
            details: parsed.error.errors.map((e) => ({
              path: e.path.join('.'),
              message: e.message,
            })),
            request_id: request.id,
          },
        });
      }

      const { user_id, permission_id, agent_policy_decision, request_id, tool_name } = parsed.data;
      const scope = await scopeWithinOrg(parsed.data.scope);
      const routeColumns = divergenceRouteColumns(parsed.data);
      const ctx = await buildContextForUser(user_id, scope);
      if (!ctx) {
        return reply.status(404).send({
          error: { code: 'USER_NOT_FOUND', message: 'No such user_id' },
        });
      }

      // tool_name lets the resolver match agent-policy allowed_tools against
      // the MCP tool being invoked (they are tool-name globs).
      const result = resolvePermission(ctx, permission_id, scope, { tool_name: tool_name ?? null });

      // Fire-and-forget telemetry — failures don't block the response.
      void recordDivergence({
        request_id: request_id ?? request.id,
        user_id,
        org_id: scope.org_id ?? null,
        permission_id,
        scope_type: scope.project_id ? 'project' : scope.org_id ? 'org' : 'global',
        scope_id: scope.project_id ?? scope.org_id ?? null,
        legacy_decision: agent_policy_decision,
        resolved: result,
        route_method: routeColumns.route_method,
        route_path: routeColumns.route_path,
        logger: { warn: (obj, msg) => fastify.log.warn(obj, msg) },
      });

      return reply.send({
        data: {
          decision: result.decision,
          reason: result.reason,
          group_id: result.group_id,
        },
      });
    },
  );
}
