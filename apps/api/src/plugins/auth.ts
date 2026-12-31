import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq, and, isNull, gt } from 'drizzle-orm';
import { db } from '../db/index.js';
import { sessions } from '../db/schema/sessions.js';
import { users } from '../db/schema/users.js';
import { organizationMemberships } from '../db/schema/organization-memberships.js';
import { organizations } from '../db/schema/organizations.js';
import { impersonationSessions } from '../db/schema/impersonation-sessions.js';
import { resolveUserOrgRoles } from '../services/role-resolver.js';
import { resolveEffectiveOrg } from './org-context.js';
import {
  type DeviceAuthErrorCode,
  DeviceAuthFailureLimiter,
  SESSION_EXPIRES_HEADER,
  WS_CLOSE,
  WS_REASON_NOT_A_MEMBER,
  type WsRefusal,
  deviceAuthErrorBody,
  deviceAuthThrottledBody,
  isDeviceToken,
  apiKeyHolder,
  apiKeyRequestRefusal,
  impersonatedApiKeyScope,
  PROJECT_RESTRICTED_ROUTE_FLAG,
  agentDisabledBody,
} from '@bigbluebam/shared';
import { authenticateDeviceToken, touchDeviceSession } from '../services/device-session.service.js';
import { findApiKeyForToken } from '../lib/api-key-lookup.js';

const deviceAuthFailures = new DeviceAuthFailureLimiter();

const UUID_REGEX_HEADER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class OrgMembershipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrgMembershipError';
  }
}

export interface OrgMembership {
  org_id: string;
  role: string;
  is_default: boolean;
}

export interface AuthUser {
  id: string;
  org_id: string;
  email: string;
  display_name: string;
  avatar_url: string | null;
  role: string;
  timezone: string;
  is_active: boolean;
  is_superuser: boolean;
  /**
   * Actor kind from users.kind (migration 0127 / AGENTIC_TODO §10). Used by
   * agent-only routes (heartbeat, self-report) to gate on "this must be a
   * service account" without string-matching the bbam_svc_ key prefix.
   */
  kind: 'human' | 'agent' | 'service';
  api_key_scope: string | null;
  /**
   * The projects an API key is restricted to (api_keys.project_ids), or
   * null/undefined when the request is not limited to projects. Project
   * guards in middleware/authorize.ts refuse other projects, and routes with
   * no project guard refuse such a key (enforceProjectRestrictedKey).
   */
  api_key_project_ids?: string[] | null;
  org_memberships: OrgMembership[];
  active_org_id: string;
  /**
   * True when a SuperUser is currently viewing a context (org) that is not
   * their home/default org, as set via POST /superuser/context/switch (the
   * `active_org_id` is stored on the session row and honored here). Writes
   * made while this is true are tagged `via_superuser_context` in the
   * activity_log.
   */
  is_superuser_viewing: boolean;
}

export interface SessionContext {
  id: string;
  activeOrgId: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser | null;
    sessionId: string | null;
    session: SessionContext | null;
    impersonator: AuthUser | null;  // the SuperUser doing the impersonating
    isImpersonating: boolean;
    /**
     * True when the current request's org context was derived from a
     * SuperUser switched context (sessions.active_org_id) rather than the
     * user's home/default org membership. Used to tag writes in activity_log.
     */
    viaSuperuserContext: boolean;
    /** How request.user was authenticated, or null when it was not. */
    authMethod: 'session' | 'api_key' | 'device' | null;
    /** Set when authenticated with a device (bbs_) Bearer token. */
    deviceSession: DeviceSessionContext | null;
    /** Why a bbs_ token was refused; requireAuth reports it as the 401 code. */
    deviceAuthError: DeviceAuthErrorCode | null;
    /** On a WebSocket upgrade: a refusal for the socket handler to close with. */
    wsRefusal: WsRefusal | null;
    /** Set by a project guard once a project-restricted key's project was checked. */
    apiKeyProjectChecked: boolean;
  }
  interface FastifyContextConfig {
    /** A POST/PUT/PATCH/DELETE route that only reads: 'read' API keys may call it. */
    readScopeAllowed?: boolean;
    /** A route without a project guard that project-restricted API keys may still call. */
    projectRestrictedKeyAllowed?: boolean;
  }
}

export interface DeviceSessionContext {
  id: string;
  device_id: string;
  expires_at: Date;
}

interface BaseUserRow {
  id: string;
  org_id: string;
  email: string;
  display_name: string;
  avatar_url: string | null;
  timezone: string;
  is_active: boolean;
  is_superuser: boolean;
  kind: 'human' | 'agent' | 'service';
}

/**
 * Resolves the active organization context for a user.
 *
 * Precedence:
 *   1. X-Org-Id request header (if user is a member of that org)
 *   2. The user's default membership (is_default=true)
 *   3. The user's first membership (by joined_at)
 * A user with no membership in a live org has no org context (403).
 * users.org_id is never used here: it is the home org, not membership.
 */
async function resolveOrgContext(
  userId: string,
  requestedOrgId: string | undefined,
): Promise<{ memberships: OrgMembership[]; activeOrgId: string; activeRole: string }> {
  // Wave E.F: role is no longer a column on organization_memberships. It
  // is resolved per-org from account_group_memberships → permission_groups.
  // We fetch both in a single round-trip via resolveUserOrgRoles, then
  // zip the per-membership row with its resolved role.
  const [rows, rolesByOrg] = await Promise.all([
    db
      .select({
        org_id: organizationMemberships.org_id,
        is_default: organizationMemberships.is_default,
        joined_at: organizationMemberships.joined_at,
      })
      .from(organizationMemberships)
      // Exclude memberships to soft-deleted orgs (migration 0191). The delete
      // route drops these rows, but the join keeps auth correct even if one
      // lingers — a member can never resolve into a deleted org.
      .innerJoin(organizations, eq(organizations.id, organizationMemberships.org_id))
      .where(and(eq(organizationMemberships.user_id, userId), isNull(organizations.deleted_at))),
    resolveUserOrgRoles(userId),
  ]);

  if (rows.length === 0) {
    // No membership in any live org: the user has no org to act in.
    // users.org_id (the home org) is not membership: a member removed from
    // their home org still carries it, so it never grants access here.
    //
    // This applies to SuperUsers too, by design: a SuperUser whose last
    // membership ends (removed, or their only org deleted) gets 403 on
    // every request, /superuser included, until another SuperUser adds a
    // membership back (SuperUser People page, addMembership). With no
    // other SuperUser left, an operator creates a fresh account with
    // `cli create-admin` or `cli create-user` and promotes it with
    // `cli grant-superuser`, then adds the old account back. Letting
    // SuperUser status alone stand in for an org would reopen the
    // home-org fallback this replaced.
    throw new OrgMembershipError('User has no active organization memberships');
  }

  // Sort by joined_at ascending so "first membership" is deterministic.
  rows.sort((a, b) => new Date(a.joined_at).getTime() - new Date(b.joined_at).getTime());

  const memberships: OrgMembership[] = rows.map((r) => ({
    org_id: r.org_id,
    // A membership without a group row is a guest (fail closed); a custom
    // group already resolved to 'member' in rolesByOrg. The Wave A backfill
    // (migration 0148) ensured every existing membership had a matching
    // group row, so this fallback is only hit when a row is created outside
    // the supported write paths.
    role: rolesByOrg.get(r.org_id) ?? 'guest',
    is_default: r.is_default,
  }));

  let active: OrgMembership | undefined;

  if (requestedOrgId) {
    active = memberships.find((m) => m.org_id === requestedOrgId);
    if (!active) {
      throw new OrgMembershipError(
        `User is not a member of the requested organization: ${requestedOrgId}`,
      );
    }
  }
  const chosen = active ?? memberships.find((m) => m.is_default) ?? memberships[0];
  if (!chosen) {
    // Unreachable: rows.length > 0 was checked above.
    throw new OrgMembershipError('User has no active organization memberships');
  }

  return {
    memberships,
    activeOrgId: chosen.org_id,
    activeRole: chosen.role,
  };
}

function getRequestedOrgId(request: FastifyRequest): string | undefined {
  const header = request.headers['x-org-id'];
  let value: string | undefined;
  if (typeof header === 'string' && header.length > 0) value = header;
  else if (Array.isArray(header) && header.length > 0) value = header[0];
  if (!value) return undefined;
  // Validate UUID shape; silently ignore malformed header values.
  if (value.length !== 36 || !UUID_REGEX_HEADER.test(value)) return undefined;
  return value;
}

export async function buildAuthUser(
  row: BaseUserRow,
  apiKeyScope: string | null,
  request: FastifyRequest,
  sessionActiveOrgId: string | null = null,
  apiKeyOrgId: string | null = null,
  apiKeyProjectIds: string[] | null = null,
): Promise<AuthUser> {
  // P2-8: For API-key auth on non-SuperUser callers, the key's own org_id
  // is authoritative — X-Org-Id header is ignored. For SuperUser API keys
  // we still honor X-Org-Id (same rules as session auth) because
  // SuperUsers can legitimately operate across orgs.
  const requestedOrgId =
    apiKeyOrgId && !row.is_superuser ? undefined : getRequestedOrgId(request);
  const { memberships, activeOrgId, activeRole } = await resolveOrgContext(
    row.id,
    requestedOrgId,
  );

  // P2-8: Pin the effective org to the key's org_id for non-SuperUser
  // API-key auth. We still resolve memberships above so downstream code
  // has the full membership list; we just override the "active" org.
  let keyScopedOrgId: string | null = null;
  let keyScopedRole: string | null = null;
  if (apiKeyOrgId && !row.is_superuser) {
    const keyMembership = memberships.find((m) => m.org_id === apiKeyOrgId);
    // A key acts in its own org with the user's role there. Once the user
    // has left that org the key no longer works (same rule as the product
    // apis), instead of keeping a reduced role in an org they left.
    if (!keyMembership) {
      throw new OrgMembershipError('The API key belongs to an organization this account is no longer a member of');
    }
    keyScopedOrgId = apiKeyOrgId;
    keyScopedRole = keyMembership.role;
  }

  // Resolve the effective org/role + SuperUser-viewing banner. The precedence
  // (API-key pin > explicit X-Org-Id header > sticky session active_org_id >
  // membership default) lives in the pure `resolveEffectiveOrg` so it stays
  // unit-tested in isolation (apps/api/test/auth-org-precedence.test.ts) — that
  // is where the e6c9b731 regression (sticky session org clobbering an explicit
  // X-Org-Id header) is pinned.
  const { orgId: finalOrgId, role: finalRole, isSuperuserViewing } = resolveEffectiveOrg({
    keyScopedOrgId,
    keyScopedRole,
    activeOrgId,
    activeRole,
    requestedOrgId,
    sessionActiveOrgId,
    memberships,
    isSuperuser: row.is_superuser,
  });

  return {
    id: row.id,
    org_id: finalOrgId,
    email: row.email,
    display_name: row.display_name,
    avatar_url: row.avatar_url,
    role: finalRole,
    timezone: row.timezone,
    is_active: row.is_active,
    is_superuser: row.is_superuser,
    kind: row.kind,
    api_key_scope: apiKeyScope,
    api_key_project_ids: apiKeyProjectIds && apiKeyProjectIds.length > 0 ? apiKeyProjectIds : null,
    org_memberships: memberships,
    active_org_id: finalOrgId,
    is_superuser_viewing: isSuperuserViewing,
  };
}

/**
 * Resolves the current org id for a request, applying SuperUser context
 * switch rules. Returns both the org id and a flag indicating whether the
 * SuperUser-viewing override was applied. This is the canonical helper for
 * "which org is this request acting on". Most route handlers should prefer
 * `request.user.active_org_id` (already resolved) — this exists for callers
 * outside the auth hook that need to inspect the rule directly.
 */
export function resolveCurrentOrgId(
  _session: SessionContext | null,
  user: Pick<AuthUser, 'active_org_id' | 'is_superuser_viewing'> | null,
): { orgId: string | null; isSuperuserViewing: boolean } {
  if (!user) return { orgId: null, isSuperuserViewing: false };
  return { orgId: user.active_org_id, isSuperuserViewing: user.is_superuser_viewing };
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getImpersonateHeader(request: FastifyRequest): string | undefined {
  const header = request.headers['x-impersonate-user'];
  if (typeof header === 'string' && header.length > 0) return header;
  if (Array.isArray(header) && header.length > 0) return header[0];
  return undefined;
}

async function authPlugin(fastify: FastifyInstance) {
  fastify.decorateRequest('user', null);
  fastify.decorateRequest('sessionId', null);
  fastify.decorateRequest('session', null);
  fastify.decorateRequest('impersonator', null);
  fastify.decorateRequest('isImpersonating', false);
  fastify.decorateRequest('viaSuperuserContext', false);
  fastify.decorateRequest('authMethod', null);
  fastify.decorateRequest('deviceSession', null);
  fastify.decorateRequest('deviceAuthError', null);
  fastify.decorateRequest('wsRefusal', null);
  fastify.decorateRequest('apiKeyProjectChecked', false);

  // A project-restricted API key may only use routes that confine it to a
  // project: every route registered after this plugin gets a final
  // preHandler that refuses such a key unless one of the project guards in
  // middleware/authorize.ts checked its project (or the route opts in with
  // config.projectRestrictedKeyAllowed, e.g. GET /auth/me).
  fastify.addHook('onRoute', (routeOptions) => {
    const existing = routeOptions.preHandler;
    const list = existing ? (Array.isArray(existing) ? [...existing] : [existing]) : [];
    list.push(enforceProjectRestrictedKey);
    routeOptions.preHandler = list;
  });

  // P1-19: is_active is checked at this auth preHandler on every request
  // (the JOIN fetches users.is_active fresh each time). Long-running handlers
  // may continue with stale is_active=true if a user is deactivated after
  // this check passes. For typical request durations (<100ms) the window is
  // negligible; we accept this trade-off rather than re-querying mid-handler.
  fastify.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
    // Try session cookie first
    const sessionId = request.cookies?.session;
    if (sessionId) {
      const result = await db
        .select({
          session: sessions,
          user: {
            id: users.id,
            org_id: users.org_id,
            email: users.email,
            display_name: users.display_name,
            avatar_url: users.avatar_url,
            timezone: users.timezone,
            is_active: users.is_active,
            is_superuser: users.is_superuser,
            kind: users.kind,
            last_seen_at: users.last_seen_at,
          },
        })
        .from(sessions)
        .innerJoin(users, eq(sessions.user_id, users.id))
        // Device rows authenticate only by Bearer token hash, never by id.
        .where(and(eq(sessions.id, sessionId), eq(sessions.kind, 'web')))
        .limit(1);

      const row = result[0];
      if (row && new Date(row.session.expires_at).getTime() + 30_000 > Date.now() && row.user.is_active) {
        const sessionActiveOrgId = row.session.active_org_id ?? null;
        request.user = await buildAuthUser(row.user, null, request, sessionActiveOrgId);
        request.authMethod = 'session';
        request.sessionId = sessionId;
        request.session = {
          id: sessionId,
          activeOrgId: sessionActiveOrgId,
        };
        request.viaSuperuserContext = request.user.is_superuser_viewing;

        // Fire-and-forget update of sessions.last_used_at, throttled to at
        // most one write per 60 seconds per session. We check the value we
        // already SELECTed above rather than re-reading.
        const lastUsed = row.session.last_used_at
          ? new Date(row.session.last_used_at).getTime()
          : 0;
        if (Date.now() - lastUsed > 60_000) {
          db.update(sessions)
            .set({ last_used_at: new Date() })
            .where(eq(sessions.id, sessionId))
            .catch((err) => {
              request.log.warn({ err }, 'Failed to update sessions.last_used_at');
            });
        }

        // Also bump users.last_seen_at, throttled to at most once per 5
        // minutes per user. This drives the presence dots in Banter.
        const lastSeen = row.user.last_seen_at
          ? new Date(row.user.last_seen_at).getTime()
          : 0;
        if (Date.now() - lastSeen > 5 * 60_000) {
          db.update(users)
            .set({ last_seen_at: new Date() })
            .where(eq(users.id, row.user.id))
            .catch((err) => {
              request.log.warn({ err }, 'Failed to update users.last_seen_at');
            });
        }
        return;
      }
    }

    // Try Bearer token (API key)
    const authHeader = request.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.slice(7);

      // Device (mobile) token: resolved by hash, never falls through to the
      // API-key path. A refused token records why, for requireAuth's 401.
      if (isDeviceToken(token)) {
        if (deviceAuthFailures.isBlocked(request.ip)) {
          // On a WebSocket upgrade, leave the refusal to the socket handler so
          // it closes with the contract code instead of failing the handshake.
          if (request.ws) {
            request.wsRefusal = { code: WS_CLOSE.RATE_LIMITED, reason: 'RATE_LIMITED' };
            return;
          }
          return reply.status(429).send(deviceAuthThrottledBody(request.id));
        }
        const result = await authenticateDeviceToken(token);
        if (!result.ok) {
          deviceAuthFailures.recordFailure(request.ip);
          request.deviceAuthError = result.code;
          return;
        }
        const { session, user } = result;
        const sessionActiveOrgId = session.active_org_id ?? null;
        // A device session acts as the user without platform SuperUser
        // powers: SuperUser routes, impersonation and cross-org viewing stay
        // web-only.
        request.user = await buildAuthUser(
          { ...user, is_superuser: false },
          null,
          request,
          sessionActiveOrgId,
        );
        request.authMethod = 'device';
        request.sessionId = session.id;
        request.session = { id: session.id, activeOrgId: sessionActiveOrgId };
        const expiresAt = touchDeviceSession(session, (err) => {
          request.log.warn({ err }, 'Failed to update device session');
        });
        // device_id is NOT NULL for device rows (sessions_device_fields_check).
        request.deviceSession = { id: session.id, device_id: session.device_id ?? '', expires_at: expiresAt };
        const lastSeen = user.last_seen_at ? new Date(user.last_seen_at).getTime() : 0;
        if (Date.now() - lastSeen > 5 * 60_000) {
          db.update(users)
            .set({ last_seen_at: new Date() })
            .where(eq(users.id, user.id))
            .catch((err) => {
              request.log.warn({ err }, 'Failed to update users.last_seen_at');
            });
        }
        return;
      }

      // API key. The lookup, rotation and expiry rules live in
      // @bigbluebam/shared (matchApiKey) via lib/api-key-lookup.ts, shared
      // with the iCal token path and mirrored by every product api.
      const candidate = await findApiKeyForToken(token, { log: request.log });
      if (candidate) {
        if (candidate.agent_disabled) {
          // The key is genuine, but an org admin has switched its agent off.
          // Refuse it here so the kill switch covers every REST call, not
          // only MCP tool calls. A WebSocket upgrade is left unauthenticated.
          if (request.ws) return;
          return reply.status(403).send(agentDisabledBody(request.id));
        }
        // A 'read' key makes no changes; this service confines
        // project-restricted keys itself (project guards + the onRoute
        // preHandler above), so only the scope rule applies here.
        const refusal = apiKeyRequestRefusal(
          candidate.apiKey,
          { method: request.method, routeConfig: routeConfigOf(request) },
          { projectRestrictionSupported: true },
        );
        if (refusal) {
          return reply.status(403).send({
            error: { code: refusal.code, message: refusal.message, details: [], request_id: request.id },
          });
        }
        // P2-8: pass the key's org_id — for non-SuperUser keys this pins the
        // request's org context to the key's org regardless of what X-Org-Id
        // says. apiKeyHolder drops SuperUser powers for a key someone else
        // minted, so such a key is always pinned to its org.
        request.user = await buildAuthUser(
          apiKeyHolder(candidate.user, candidate.apiKey),
          candidate.apiKey.scope,
          request,
          null,
          candidate.apiKey.org_id,
          candidate.apiKey.project_ids,
        );
        request.authMethod = 'api_key';
        return;
      }
    }
    } catch (err) {
      if (err instanceof OrgMembershipError) {
        if (request.ws) {
          request.wsRefusal = { code: WS_CLOSE.NOT_A_MEMBER, reason: WS_REASON_NOT_A_MEMBER };
          return;
        }
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message: err.message,
            details: [],
            request_id: request.id,
          },
        });
      }
      throw err;
    }
  });

  // Impersonation hook: runs AFTER main auth, only SuperUsers can impersonate
  fastify.addHook('preHandler', async (request: FastifyRequest) => {
    const impersonateHeader = getImpersonateHeader(request);
    if (!impersonateHeader) return;
    // Silently ignore if not a superuser
    if (!request.user || request.user.is_superuser !== true) return;
    // Validate UUID shape
    if (typeof impersonateHeader !== 'string' || impersonateHeader.length !== 36) return;
    if (!UUID_REGEX.test(impersonateHeader)) return;
    // No-op on self-impersonation
    if (impersonateHeader === request.user.id) return;

    const result = await db
      .select({
        id: users.id,
        org_id: users.org_id,
        email: users.email,
        display_name: users.display_name,
        avatar_url: users.avatar_url,
        timezone: users.timezone,
        is_active: users.is_active,
        is_superuser: users.is_superuser,
        kind: users.kind,
      })
      .from(users)
      .where(eq(users.id, impersonateHeader))
      .limit(1);

    const target = result[0];
    if (!target) return;
    if (!target.is_active) return;
    if (target.is_superuser) return; // prevent SU impersonation chaining

    // Require an active (non-expired, non-ended) impersonation session
    // created via POST /v1/platform/impersonate.
    const now = new Date();
    const activeSession = await db
      .select({ id: impersonationSessions.id })
      .from(impersonationSessions)
      .where(
        and(
          eq(impersonationSessions.superuser_id, request.user.id),
          eq(impersonationSessions.target_user_id, target.id),
          isNull(impersonationSessions.ended_at),
          gt(impersonationSessions.expires_at, now),
        ),
      )
      .limit(1);

    if (activeSession.length === 0) return;

    request.impersonator = request.user;
    // Impersonation swaps to the target user. The target is not a SuperUser
    // (we rejected SU→SU above), so they cannot be "viewing" via a switched
    // context — reset the flag regardless of what the SU's session had.
    // An API key's scope and project restriction stay with the request.
    request.user = await buildAuthUser(
      target,
      impersonatedApiKeyScope(request.impersonator),
      request,
      null,
      null,
      request.impersonator.api_key_project_ids ?? null,
    );
    request.isImpersonating = true;
    request.viaSuperuserContext = false;
  });

  fastify.addHook('onSend', async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.isImpersonating && request.impersonator) {
      reply.header('X-Impersonating', 'true');
      reply.header('X-Impersonator', request.impersonator.id);
    }
    if (request.deviceSession) {
      reply.header(SESSION_EXPIRES_HEADER, request.deviceSession.expires_at.toISOString());
    }
  });
}

function routeConfigOf(request: FastifyRequest): Record<string, unknown> | undefined {
  return request.routeOptions?.config as unknown as Record<string, unknown> | undefined;
}

/**
 * Final preHandler on every route (added by the onRoute hook): a
 * project-restricted API key passes only where a project guard checked its
 * project, or where the route opts in.
 */
export async function enforceProjectRestrictedKey(request: FastifyRequest, reply: FastifyReply) {
  const projectIds = request.user?.api_key_project_ids;
  if (!projectIds || projectIds.length === 0) return;
  if (request.apiKeyProjectChecked) return;
  if (routeConfigOf(request)?.[PROJECT_RESTRICTED_ROUTE_FLAG] === true) return;
  return reply.status(403).send({
    error: {
      code: 'API_KEY_PROJECT_RESTRICTED',
      message: 'This API key is limited to specific projects and cannot be used here.',
      details: [],
      request_id: request.id,
    },
  });
}

/** The 401 for an unauthenticated request: a device token's own code if one was refused. */
function sendUnauthenticated(request: FastifyRequest, reply: FastifyReply) {
  if (request.deviceAuthError) {
    return reply.status(401).send(deviceAuthErrorBody(request.deviceAuthError, request.id));
  }
  return reply.status(401).send({
    error: {
      code: 'UNAUTHORIZED',
      message: 'Authentication required',
      details: [],
      request_id: request.id,
    },
  });
}

export default fp(authPlugin, {
  name: 'auth',
  dependencies: ['@fastify/cookie'],
});

export async function requireAuth(request: FastifyRequest, reply: FastifyReply) {
  if (!request.user) {
    return sendUnauthenticated(request, reply);
  }
}

/**
 * Refuses device (mobile Bearer) sessions. For actions that mint other
 * credentials, such as API keys, which stay web-only.
 */
export async function requireWebSession(request: FastifyRequest, reply: FastifyReply) {
  if (request.authMethod === 'device') {
    return reply.status(403).send({
      error: {
        code: 'DEVICE_SESSION_NOT_ALLOWED',
        message: 'This action is not available from a device session; use the web app',
        details: [],
        request_id: request.id,
      },
    });
  }
}

/** Requires the API key scope to allow the given operation type.
 *  Hierarchy: admin > read_write > read
 *  Session auth (no API key) always passes. A SuperUser's API key is held
 *  to its scope like any other key.
 *
 *  This limits API KEYS only. It is not a role check: requireScope('admin')
 *  lets every signed-in member, viewer and guest through. Admin-only routes
 *  also need requireOrgAdmin (middleware/require-org-admin.ts) or an inline
 *  role check; test/role-gates/admin-scope-routes.test.ts enforces this. */
export function requireScope(minScope: 'read' | 'read_write' | 'admin') {
  const scopeHierarchy = ['read', 'read_write', 'admin'];
  const minLevel = scopeHierarchy.indexOf(minScope);

  // Known limitation (P1-23): Scope is cached at auth time; revoked keys
  // remain valid until request completes. Re-querying on every scope check
  // would add a DB round-trip to every authorized call — the window is
  // bounded by request duration so we accept this trade-off.
  return async function checkScope(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user) {
      return sendUnauthenticated(request, reply);
    }
    if (request.user.api_key_scope == null) return; // Session auth, no scope restriction

    const userScopeLevel = scopeHierarchy.indexOf(request.user.api_key_scope);
    if (userScopeLevel < minLevel) {
      return reply.status(403).send({
        error: {
          code: 'FORBIDDEN',
          message: `API key requires '${minScope}' scope or higher`,
          details: [],
          request_id: request.id,
        },
      });
    }
  };
}

