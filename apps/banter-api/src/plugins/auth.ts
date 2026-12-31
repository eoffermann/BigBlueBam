import fp from 'fastify-plugin';
import {
  type DeviceAuthErrorCode,
  SESSION_EXPIRES_HEADER,
  WS_CLOSE,
  WS_REASON_NOT_A_MEMBER,
  type WsRefusal,
  deviceAuthErrorBody,
  deviceAuthThrottledBody,
  isDeviceToken,
  apiKeyHolder,
  API_KEY_CANDIDATE_FETCH_LIMIT,
  LegacyApiKeyAttempts,
  apiKeyLookupHash,
  apiKeyPinnedOrg,
  apiKeyPrefix,
  apiKeyRequestRefusal,
  impersonatedApiKeyScope,
  matchApiKey,
  agentDisabledBody,
  membershipOrgRole,
} from '@bigbluebam/shared';
import { authenticateDeviceToken, deviceAuthFailures } from '../lib/device-auth.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import argon2 from 'argon2';
import { db } from '../db/index.js';
import {
  sessions,
  users,
  apiKeys,
  organizationMemberships,
  accountGroupMemberships,
  permissionGroups,
  impersonationSessions,
} from '../db/schema/index.js';
import { touchActivity } from '../services/presence.service.js';

// Legacy key rows (minted before key_lookup existed) each token already
// failed against, so a failing token costs bounded Argon2 work and never
// blocks another token (LegacyApiKeyAttempts in @bigbluebam/shared).
const legacyApiKeyAttempts = new LegacyApiKeyAttempts();

declare module 'fastify' {
  interface FastifyContextConfig {
    /** A POST/PUT/PATCH/DELETE route that only reads: 'read' API keys may call it. */
    readScopeAllowed?: boolean;
  }
}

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
  api_key_scope: string | null;
  org_memberships: OrgMembership[];
  active_org_id: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Why a device (bbs_) token was refused; requireAuth reports it as the 401 code. */
    deviceAuthError: DeviceAuthErrorCode | null;
    /** Expiry of the device session that authenticated this request. */
    deviceExpiresAt: Date | null;
    /** The device token that authenticated this request (sockets re-check it). */
    deviceToken: string | null;
    /** On a WebSocket upgrade: a refusal for the socket handler to close with. */
    wsRefusal: WsRefusal | null;
    user: AuthUser | null;
    sessionId: string | null;
    impersonator: AuthUser | null;
    isImpersonating: boolean;
  }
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
}

/**
 * Resolves the active organization context for a user.
 *
 * Precedence:
 *   1. X-Org-Id request header (if user is a member of that org) — highest
 *      precedence so SuperUser / test paths keep working.
 *   2. Session-level active_org_id from sessions.active_org_id (set by
 *      Bam's /auth/switch-org and /superuser/context/switch).
 *   3. The user's default membership (is_default=true).
 *   4. The user's first membership (by joined_at).
 *   No membership in any org: no org context (users.org_id is not membership).
 */
export async function resolveOrgContext(
  userId: string,
  // Home org (users.org_id). Not membership, so never used to grant access.
  _homeOrgId: string,
  requestedOrgId: string | undefined,
  sessionActiveOrgId: string | null = null,
  isSuperuser = false,
): Promise<{ memberships: OrgMembership[]; activeOrgId: string; activeRole: string }> {
  // Wave E.F: role resolves via account_group_memberships → permission_groups.
  const rows = await db
    .select({
      org_id: organizationMemberships.org_id,
      role: permissionGroups.legacy_role,
      group_id: accountGroupMemberships.group_id,
      is_default: organizationMemberships.is_default,
      joined_at: organizationMemberships.joined_at,
    })
    .from(organizationMemberships)
    .leftJoin(
      accountGroupMemberships,
      and(
        eq(accountGroupMemberships.user_id, organizationMemberships.user_id),
        eq(accountGroupMemberships.scope_type, 'org'),
        eq(accountGroupMemberships.scope_id, organizationMemberships.org_id),
      ),
    )
    .leftJoin(permissionGroups, eq(permissionGroups.id, accountGroupMemberships.group_id))
    .where(eq(organizationMemberships.user_id, userId));

  if (rows.length === 0) {
    // No membership in any org: the user has no org to act in. users.org_id
    // (the home org) is not membership: a member removed from their home
    // org still carries it, so it never grants access here.
    throw new OrgMembershipError('User has no active organization memberships');
  }

  rows.sort((a, b) => new Date(a.joined_at).getTime() - new Date(b.joined_at).getTime());

  const memberships: OrgMembership[] = rows.map((r) => ({
    org_id: r.org_id,
    // A custom group counts as member; no org-scope group row, as guest.
    role: membershipOrgRole(r.group_id !== null, r.role),
    is_default: r.is_default,
  }));

  let active: OrgMembership | undefined;
  if (requestedOrgId) {
    active = memberships.find((m) => m.org_id === requestedOrgId);
    if (!active) {
      // SuperUsers may view any org even without an explicit membership —
      // mirror Bam's pattern so cross-org SU visibility works in Banter too.
      if (isSuperuser) {
        return {
          memberships,
          activeOrgId: requestedOrgId,
          activeRole: 'owner',
        };
      }
      throw new OrgMembershipError(
        `User is not a member of the requested organization: ${requestedOrgId}`,
      );
    }
  }
  // Prefer sessions.active_org_id over the is_default fallback. This is the
  // org the user last switched to via Bam's /auth/switch-org or
  // /superuser/context/switch — Banter shares the same session cookie so it
  // should honor the same pin.
  if (!active && sessionActiveOrgId) {
    active = memberships.find((m) => m.org_id === sessionActiveOrgId);
    if (!active && isSuperuser) {
      // SuperUser is viewing an org they are not a native member of.
      return {
        memberships,
        activeOrgId: sessionActiveOrgId,
        activeRole: 'owner',
      };
    }
    // If a non-SU's session points at an org they've since been removed from,
    // silently fall through to the default-membership fallback below.
  }
  const chosen = active ?? memberships.find((m) => m.is_default) ?? memberships[0];
  if (!chosen) {
    // Unreachable: rows.length > 0 was checked above.
    throw new OrgMembershipError('User has no organization memberships');
  }

  return {
    memberships,
    activeOrgId: chosen.org_id,
    activeRole: chosen.role,
  };
}

export function getRequestedOrgId(request: FastifyRequest): string | undefined {
  const header = request.headers['x-org-id'];
  let value: string | undefined;
  if (typeof header === 'string' && header.length > 0) value = header;
  else if (Array.isArray(header) && header.length > 0) value = header[0];
  if (!value) return undefined;
  // Validate UUID shape; silently ignore malformed header values.
  if (value.length !== 36 || !UUID_REGEX_HEADER.test(value)) return undefined;
  return value;
}

async function buildAuthUser(
  row: BaseUserRow,
  apiKeyScope: string | null,
  request: FastifyRequest,
  sessionActiveOrgId: string | null = null,
  pinnedOrgId: string | null = null,
): Promise<AuthUser> {
  // An API key acts in the org it was minted for (apiKeyPinnedOrg in
  // @bigbluebam/shared): X-Org-Id cannot move it, and once the user has
  // left that org the key gets 403.
  const requestedOrgId = pinnedOrgId ?? getRequestedOrgId(request);
  const { memberships, activeOrgId, activeRole } = await resolveOrgContext(
    row.id,
    row.org_id,
    requestedOrgId,
    sessionActiveOrgId,
    row.is_superuser,
  );
  if (pinnedOrgId && activeOrgId !== pinnedOrgId) {
    throw new OrgMembershipError('The API key belongs to an organization this account is no longer a member of');
  }

  return {
    id: row.id,
    org_id: activeOrgId,
    email: row.email,
    display_name: row.display_name,
    avatar_url: row.avatar_url,
    role: activeRole,
    timezone: row.timezone,
    is_active: row.is_active,
    is_superuser: row.is_superuser,
    api_key_scope: apiKeyScope,
    org_memberships: memberships,
    active_org_id: activeOrgId,
  };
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
  fastify.decorateRequest('deviceAuthError', null);
  fastify.decorateRequest('deviceExpiresAt', null);
  fastify.decorateRequest('deviceToken', null);
  fastify.decorateRequest('wsRefusal', null);
  fastify.addHook('onSend', async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.deviceExpiresAt) {
      reply.header(SESSION_EXPIRES_HEADER, request.deviceExpiresAt.toISOString());
    }
  });
  fastify.decorateRequest('sessionId', null);
  fastify.decorateRequest('impersonator', null);
  fastify.decorateRequest('isImpersonating', false);

  fastify.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
    // Try session cookie first
    const sessionId = request.cookies?.session;
    if (sessionId) {
      const result = await db
        .select({
          session: {
            id: sessions.id,
            expires_at: sessions.expires_at,
            active_org_id: sessions.active_org_id,
          },
          user: {
            id: users.id,
            org_id: users.org_id,
            email: users.email,
            display_name: users.display_name,
            avatar_url: users.avatar_url,
            timezone: users.timezone,
            is_active: users.is_active,
            is_superuser: users.is_superuser,
          },
        })
        .from(sessions)
        .innerJoin(users, eq(sessions.user_id, users.id))
        .where(eq(sessions.id, sessionId))
        .limit(1);

      const row = result[0];
      if (row && new Date(row.session.expires_at) > new Date() && row.user.is_active) {
        const sessionActiveOrgId = row.session.active_org_id ?? null;
        request.user = await buildAuthUser(row.user, null, request, sessionActiveOrgId);
        request.sessionId = sessionId;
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
        const device = await authenticateDeviceToken(token, (err) => {
          request.log.warn({ err }, 'Failed to update device session');
        });
        if (!device.ok) {
          deviceAuthFailures.recordFailure(request.ip);
          request.deviceAuthError = device.code;
          return;
        }
        // A device session acts as the user without platform SuperUser powers.
        request.user = await buildAuthUser({ ...device.user, is_superuser: false }, null, request, device.activeOrgId);
        request.sessionId = device.sessionId;
        request.deviceExpiresAt = device.expiresAt;
        request.deviceToken = token;
        return;
      }
      // API key. The lookup, rotation, scope and org rules are shared with
      // the api (@bigbluebam/shared): one row by key_lookup, or a bounded check
      // of usable legacy rows that share the token's 8-char prefix.
      const lookup = await apiKeyLookupHash(token);
      const now = new Date();
      const candidates = await db
        .select({
          apiKey: apiKeys,
          user: {
            id: users.id,
            org_id: users.org_id,
            email: users.email,
            display_name: users.display_name,
            avatar_url: users.avatar_url,
            timezone: users.timezone,
            is_active: users.is_active,
            is_superuser: users.is_superuser,
          },
          // Agent kill switch: an org admin disabled this agent (see
          // agentDisabledBody in @bigbluebam/shared).
          agent_disabled: sql<boolean>`exists (select 1 from agent_policies ap where ap.agent_user_id = ${users.id} and ap.enabled = false)`,
        })
        .from(apiKeys)
        .innerJoin(users, eq(apiKeys.user_id, users.id))
        .where(
          or(
            eq(apiKeys.key_lookup, lookup),
            and(
              isNull(apiKeys.key_lookup),
              eq(apiKeys.key_prefix, apiKeyPrefix(token)),
              or(isNull(apiKeys.expires_at), gt(apiKeys.expires_at, now)),
              or(isNull(apiKeys.rotated_at), gt(apiKeys.rotation_grace_expires_at, now)),
            ),
          ),
        )
        .orderBy(sql`${apiKeys.key_lookup} IS NULL`, sql`${apiKeys.last_used_at} DESC NULLS LAST`)
        .limit(API_KEY_CANDIDATE_FETCH_LIMIT);

      const match = await matchApiKey({
        token,
        lookup,
        candidates,
        verify: (hash, value) => argon2.verify(hash, value),
        now,
        attempts: legacyApiKeyAttempts,
        onVerifyError: (err, keyId) =>
          request.log.warn({ err, api_key_id: keyId }, 'argon2.verify threw on api key candidate; treating as invalid'),
      });
      if (match) {
        const candidate = match.candidate;
        // A disabled agent's key is refused (agent policy kill switch).
        if (candidate.agent_disabled) {
          return reply.status(403).send(agentDisabledBody(request.id));
        }
        // A 'read' key makes no changes, and this service cannot confine a
        // project-restricted key to its projects, so such a key is refused.
        const refusal = apiKeyRequestRefusal(
          candidate.apiKey,
          { method: request.method, routeConfig: request.routeOptions?.config as unknown as Record<string, unknown> | undefined },
          { projectRestrictionSupported: false },
        );
        if (refusal) {
          return reply.status(403).send({
            error: { code: refusal.code, message: refusal.message, details: [], request_id: request.id },
          });
        }
        // The key acts in its own org (X-Org-Id cannot move it); a SuperUser's
        // own key may still pick an org with X-Org-Id.
        request.user = await buildAuthUser(apiKeyHolder(candidate.user, candidate.apiKey), candidate.apiKey.scope, request, null,
          apiKeyPinnedOrg(candidate.apiKey, apiKeyHolder(candidate.user, candidate.apiKey)),
        );
        // Record use; a legacy key gets its key_lookup on first use.
        const usedAt = new Date();
        db.update(apiKeys)
          .set(match.legacy ? { last_used_at: usedAt, key_lookup: lookup } : { last_used_at: usedAt })
          .where(eq(apiKeys.id, candidate.apiKey.id))
          .catch((err) => {
            request.log.warn({ err }, 'Failed to update api_keys.last_used_at');
          });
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
    if (!request.user || request.user.is_superuser !== true) return;
    if (typeof impersonateHeader !== 'string' || impersonateHeader.length !== 36) return;
    if (!UUID_REGEX.test(impersonateHeader)) return;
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
      })
      .from(users)
      .where(eq(users.id, impersonateHeader))
      .limit(1);

    const target = result[0];
    if (!target) return;
    if (!target.is_active) return;
    if (target.is_superuser) return;

    // Require an active (non-expired, non-ended) impersonation session
    // for this (superuser, target) pair, created via POST
    // /v1/platform/impersonate on the Bam api. The impersonation_sessions
    // table is shared across the suite (one Postgres DB), so this satellite
    // honors the same 30-minute TTL as the Bam api auth plugin. Fail closed:
    // if no active session exists, do NOT swap to the target user.
    const impersonator = request.user;
    const now = new Date();
    const activeSession = await db
      .select({ id: impersonationSessions.id })
      .from(impersonationSessions)
      .where(
        and(
          eq(impersonationSessions.superuser_id, impersonator.id),
          eq(impersonationSessions.target_user_id, target.id),
          isNull(impersonationSessions.ended_at),
          gt(impersonationSessions.expires_at, now),
        ),
      )
      .limit(1);
    if (activeSession.length === 0) return;

    request.impersonator = request.user;
    // An API key's scope stays with the request (impersonatedApiKeyScope).
    request.user = await buildAuthUser(target, impersonatedApiKeyScope(request.impersonator), request);
    request.isImpersonating = true;
  });

  // Presence: any authenticated Banter request is activity (bumps
  // users.last_seen_at at most every couple of minutes). Only cookie and
  // device sessions count: an API key (agents, scripts, MCP) acting as a
  // user is not that person being present, and neither is an impersonating
  // SuperUser.
  fastify.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user || request.isImpersonating || reply.statusCode >= 400) return;
    if (request.user.api_key_scope !== null) return;
    void touchActivity(request.user.id);
  });

  fastify.addHook('onSend', async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.isImpersonating && request.impersonator) {
      reply.header('X-Impersonating', 'true');
      reply.header('X-Impersonator', request.impersonator.id);
    }
  });
}

export default fp(authPlugin, {
  name: 'auth',
  dependencies: ['@fastify/cookie'],
});

export async function requireAuth(request: FastifyRequest, reply: FastifyReply) {
  if (!request.user && request.deviceAuthError) {
    return reply.status(401).send(deviceAuthErrorBody(request.deviceAuthError, request.id));
  }
  if (!request.user) {
    return reply.status(401).send({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Authentication required',
        details: [],
        request_id: request.id,
      },
    });
  }
}
const SCOPE_HIERARCHY = ['read', 'read_write', 'admin'] as const;
// A SuperUser's API key is held to its scope like any other key.
export function requireScope(minScope: string) {
  return async function checkScope(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user && request.deviceAuthError) {
      return reply.status(401).send(deviceAuthErrorBody(request.deviceAuthError, request.id));
    }
    if (!request.user) {
      return reply.status(401).send({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
          details: [],
          request_id: request.id,
        },
      });
    }
    // Session auth (no API key) bypasses scope check
    if (request.user.api_key_scope === null) return;
    // SuperUsers bypass scope check
    const scopeLevel = SCOPE_HIERARCHY.indexOf(
      request.user.api_key_scope as (typeof SCOPE_HIERARCHY)[number],
    );
    const requiredLevel = SCOPE_HIERARCHY.indexOf(minScope as (typeof SCOPE_HIERARCHY)[number]);
    if (scopeLevel < requiredLevel) {
      return reply.status(403).send({
        error: {
          code: 'FORBIDDEN',
          message: `API key requires at least '${minScope}' scope`,
          details: [],
          request_id: request.id,
        },
      });
    }
  };
}
