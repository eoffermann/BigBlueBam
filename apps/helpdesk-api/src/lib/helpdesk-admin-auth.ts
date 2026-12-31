/**
 * Helpdesk administration guard.
 *
 * Helpdesk administration (portal settings, the admin project picker,
 * customer account upserts, ticket analytics) belongs to the owners and
 * admins of the org whose helpdesk it is. This module is the one place that
 * rule lives; every admin route uses `requireHelpdeskAdmin` as its
 * preHandler and reads the org from `helpdeskAdminOrgId(request)`.
 *
 * Who the caller is:
 *   1. A Bam session cookie (`session`): unexpired session of an active
 *      user.
 *   2. Otherwise a per-agent helpdesk key (`X-Agent-Key`, `hdag_...`),
 *      which identifies the Bam user who owns the key. Agent keys never
 *      carry SuperUser reach; a SuperUser acting across orgs uses their
 *      session.
 *
 * Which org they administer:
 *   - With an agent key, only the org the key was issued for
 *     (helpdesk_agent_api_keys.org_id): 403 when X-Org-Slug names another
 *     org or the key has no org.
 *   - When X-Org-Slug is sent (resolved earlier by resolve-tenant), that
 *     org, and only if it is one of the caller's own memberships.
 *   - Otherwise the session's active Bam org (sessions.active_org_id,
 *     written by switch-org) when the caller still belongs to it, then the
 *     caller's default membership, then their earliest membership.
 *   Memberships in soft-deleted orgs never count.
 *
 * What they need there: the `owner` or `admin` org role (resolved from
 * account_group_memberships -> permission_groups.legacy_role, the same
 * source the Bam API uses), or platform SuperUser on a session.
 *
 * Responses: 401 when no credential identifies an active user, 403 when the
 * caller is not an owner/admin of the org, 400 when a SuperUser with no
 * memberships names no org.
 *
 * Where this differs from the Bam API's own auth (apps/api/src/plugins/
 * auth.ts):
 *   - An org role held through a custom permission group (legacy_role
 *     null). The Bam API currently resolves that to `member` too; when the
 *     Bam API learns to read roles from custom groups, change this guard in
 *     the same change.
 *   - SuperUser impersonation (X-Impersonate-User) is not read: the request
 *     is decided as the SuperUser's own session.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { verifyAgentApiKey } from './agent-auth.js';
import { AGENT_KEY_NO_ORG_MESSAGE, AGENT_KEY_OTHER_ORG_MESSAGE } from './helpdesk-agent-access.js';

export interface HelpdeskAdminContext {
  userId: string;
  orgId: string;
  /** The caller's org role, or 'superuser' when access comes from SuperUser. */
  role: string;
  via: 'session' | 'agent_key';
}

declare module 'fastify' {
  interface FastifyRequest {
    helpdeskAdmin?: HelpdeskAdminContext;
  }
}

const ADMIN_ROLES = new Set(['owner', 'admin']);

interface Caller {
  userId: string;
  isSuperuser: boolean;
  sessionActiveOrgId: string | null;
  via: 'session' | 'agent_key';
  /**
   * For via 'agent_key': the org the key was issued for (null for a pre-0429
   * key with no org). The caller administers that org only.
   */
  agentKeyOrgId?: string | null;
}

export interface Membership {
  org_id: string;
  role: string | null;
  is_default: boolean;
}

function rowsOf(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) return result as Record<string, unknown>[];
  const rows = (result as { rows?: unknown } | null | undefined)?.rows;
  return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
}

function headerValue(request: FastifyRequest, name: string): string | undefined {
  const raw = request.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

async function callerFromSession(sessionId: string): Promise<Caller | null> {
  const result = await db.execute(
    sql`SELECT s.user_id, s.active_org_id, u.is_active, u.is_superuser
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.id = ${sessionId} AND s.expires_at > now()
        LIMIT 1`,
  );
  const row = rowsOf(result)[0];
  if (!row || typeof row.user_id !== 'string' || row.is_active !== true) return null;
  return {
    userId: row.user_id,
    isSuperuser: row.is_superuser === true,
    sessionActiveOrgId: typeof row.active_org_id === 'string' ? row.active_org_id : null,
    via: 'session',
  };
}

async function callerFromAgentKey(request: FastifyRequest): Promise<Caller | null> {
  // verifyAgentApiKey already refuses revoked, expired and inactive-user keys.
  const key = await verifyAgentApiKey(request, headerValue(request, 'x-agent-key'));
  if (!key) return null;
  return {
    userId: key.userId,
    isSuperuser: false,
    sessionActiveOrgId: null,
    via: 'agent_key',
    agentKeyOrgId: key.orgId,
  };
}

async function resolveCaller(request: FastifyRequest): Promise<Caller | null> {
  const sessionId = request.cookies?.session;
  if (sessionId) {
    try {
      const caller = await callerFromSession(sessionId);
      if (caller) return caller;
    } catch (err) {
      request.log.warn({ err }, 'helpdesk admin session lookup failed');
    }
  }
  return callerFromAgentKey(request);
}

/** The caller's memberships in live orgs, default first, then oldest first. */
async function loadMemberships(userId: string): Promise<Membership[]> {
  const result = await db.execute(
    sql`SELECT m.org_id, m.is_default, pg.legacy_role AS role
        FROM organization_memberships m
        JOIN organizations o ON o.id = m.org_id AND o.deleted_at IS NULL
        LEFT JOIN account_group_memberships agm
          ON agm.user_id = m.user_id
         AND agm.scope_type = 'org'
         AND agm.scope_id = m.org_id
        LEFT JOIN permission_groups pg ON pg.id = agm.group_id
        WHERE m.user_id = ${userId}
        ORDER BY m.is_default DESC, m.joined_at ASC`,
  );
  return rowsOf(result)
    .filter((r) => typeof r.org_id === 'string')
    .map((r) => ({
      org_id: r.org_id as string,
      role: typeof r.role === 'string' ? r.role : null,
      is_default: r.is_default === true,
    }));
}

async function orgIsLive(orgId: string): Promise<boolean> {
  const result = await db.execute(
    sql`SELECT o.id FROM organizations o WHERE o.id = ${orgId} AND o.deleted_at IS NULL LIMIT 1`,
  );
  return rowsOf(result).length > 0;
}

export type HelpdeskAdminDecision =
  | { ok: true; orgId: string; role: string }
  | { ok: false; status: 400 | 403; code: string; message: string };

/**
 * Pure decision: given the caller, their memberships and the org named by
 * X-Org-Slug (or null), pick the org and decide whether they administer it.
 * `superuserOrgLive` reports whether an org outside the caller's
 * memberships exists and is not deleted (only consulted for SuperUsers).
 */
export async function decideHelpdeskAdmin(
  caller: Pick<Caller, 'isSuperuser' | 'sessionActiveOrgId'>,
  memberships: Membership[],
  requestedOrgId: string | null,
  superuserOrgLive: (orgId: string) => Promise<boolean>,
): Promise<HelpdeskAdminDecision> {
  const forbidden: HelpdeskAdminDecision = {
    ok: false,
    status: 403,
    code: 'FORBIDDEN',
    message: 'Helpdesk administration requires the owner or admin role in this organization',
  };
  const allow = (orgId: string, role: string | null): HelpdeskAdminDecision => {
    if (role && ADMIN_ROLES.has(role)) return { ok: true, orgId, role };
    if (caller.isSuperuser) return { ok: true, orgId, role: 'superuser' };
    return forbidden;
  };

  if (requestedOrgId) {
    const m = memberships.find((x) => x.org_id === requestedOrgId);
    if (m) return allow(m.org_id, m.role);
    if (caller.isSuperuser && (await superuserOrgLive(requestedOrgId))) {
      return { ok: true, orgId: requestedOrgId, role: 'superuser' };
    }
    return forbidden;
  }

  const sticky = caller.sessionActiveOrgId;
  if (sticky) {
    const m = memberships.find((x) => x.org_id === sticky);
    if (m) return allow(m.org_id, m.role);
    if (caller.isSuperuser && (await superuserOrgLive(sticky))) {
      return { ok: true, orgId: sticky, role: 'superuser' };
    }
  }

  const home = memberships[0];
  if (home) return allow(home.org_id, home.role);
  if (caller.isSuperuser) {
    return {
      ok: false,
      status: 400,
      code: 'ORG_REQUIRED',
      message: 'Name the organization with the X-Org-Slug header',
    };
  }
  return forbidden;
}

/**
 * Fastify preHandler for every helpdesk admin route. On success sets
 * `request.helpdeskAdmin`; on failure replies 400/401/403.
 */
export async function requireHelpdeskAdmin(request: FastifyRequest, reply: FastifyReply) {
  const caller = await resolveCaller(request);
  if (!caller) {
    return reply.status(401).send({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Authentication required',
        details: [],
        request_id: request.id,
      },
    });
  }

  // An agent key administers only the org it was issued for: refused when
  // it has no org or when X-Org-Slug names another org.
  let requestedOrgId = request.tenantContext?.orgId ?? null;
  if (caller.via === 'agent_key') {
    const keyOrgId = caller.agentKeyOrgId ?? null;
    if (!keyOrgId || (requestedOrgId && requestedOrgId !== keyOrgId)) {
      return reply.status(403).send({
        error: {
          code: keyOrgId ? 'FORBIDDEN' : 'AGENT_KEY_NO_ORG',
          message: keyOrgId ? AGENT_KEY_OTHER_ORG_MESSAGE : AGENT_KEY_NO_ORG_MESSAGE,
          details: [],
          request_id: request.id,
        },
      });
    }
    requestedOrgId = keyOrgId;
  }

  const memberships = await loadMemberships(caller.userId);
  const decision = await decideHelpdeskAdmin(caller, memberships, requestedOrgId, orgIsLive);
  if (!decision.ok) {
    return reply.status(decision.status).send({
      error: {
        code: decision.code,
        message: decision.message,
        details: [],
        request_id: request.id,
      },
    });
  }

  request.helpdeskAdmin = {
    userId: caller.userId,
    orgId: decision.orgId,
    role: decision.role,
    via: caller.via,
  };
}

/**
 * The org an admin route acts on. Only valid after requireHelpdeskAdmin ran;
 * throws otherwise so a route wired without the guard fails closed.
 */
export function helpdeskAdminOrgId(request: FastifyRequest): string {
  const orgId = request.helpdeskAdmin?.orgId;
  if (!orgId) {
    throw new Error('helpdeskAdminOrgId called on a route without requireHelpdeskAdmin');
  }
  return orgId;
}
