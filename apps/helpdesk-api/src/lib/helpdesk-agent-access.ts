/**
 * Facts for the helpdesk agent rule (packages/shared/src/helpdesk-agent.ts)
 * read straight from the database, and the check itself, for both ways in
 * to the agent routes:
 *   - Bam-proxied calls (routes/agent.routes.ts tryInternalProxyAuth). The
 *     Bam API checks the same rule before it forwards; this side re-derives
 *     every fact rather than trusting the forwarded headers.
 *   - direct X-Agent-Key calls (routes/agent.routes.ts requireAgentAuth and
 *     lib/agent-auth.ts requireAgentAuth, used by routes/dedupe.routes.ts).
 *     A valid key proves who the caller is; the rule then decides whether
 *     they may work the queue of the org the request acts in
 *     (resolveAgentKeyOrgId).
 *
 * Org role comes from account_group_memberships -> permission_groups
 * .legacy_role, the same source the Bam API and lib/helpdesk-admin-auth.ts
 * use. Memberships in soft-deleted orgs do not count. A live agent key is a
 * helpdesk_agent_api_keys row that is not revoked and not expired, the same
 * tests lib/agent-auth.ts applies when it verifies a key.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import {
  isHelpdeskAgent,
  membershipOrgRole,
  HELPDESK_AGENT_REQUIRED_MESSAGE,
  type HelpdeskAgentFacts,
} from '@bigbluebam/shared';
import { db } from '../db/index.js';
import { resolveBamSessionIdentity, resolveKeyUserOrgId } from './bam-session.js';

function firstRow(result: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(result)) return result[0] as Record<string, unknown> | undefined;
  const rows = (result as { rows?: unknown } | null | undefined)?.rows;
  return Array.isArray(rows) ? (rows[0] as Record<string, unknown> | undefined) : undefined;
}

/**
 * The facts for (userId, orgId), or null when the user does not exist or is
 * not active.
 */
export async function loadHelpdeskAgentFacts(
  userId: string,
  orgId: string,
): Promise<HelpdeskAgentFacts | null> {
  const result = await db.execute(
    sql`SELECT u.is_superuser,
               (o.id IS NOT NULL) AS is_member,
               pg.legacy_role AS role,
               (agm.group_id IS NOT NULL) AS has_group_row,
               EXISTS (
                 SELECT 1 FROM helpdesk_agent_api_keys k
                 WHERE k.bbb_user_id = u.id
                   AND (k.revoked_at IS NULL OR k.revoked_at > now())
                   AND (k.expires_at IS NULL OR k.expires_at > now())
               ) AS has_agent_key
        FROM users u
        LEFT JOIN organization_memberships m
          ON m.user_id = u.id AND m.org_id = ${orgId}
        LEFT JOIN organizations o
          ON o.id = m.org_id AND o.deleted_at IS NULL
        LEFT JOIN account_group_memberships agm
          ON agm.user_id = u.id AND agm.scope_type = 'org' AND agm.scope_id = ${orgId}
        LEFT JOIN permission_groups pg ON pg.id = agm.group_id
        WHERE u.id = ${userId} AND u.is_active = true
        LIMIT 1`,
  );
  const row = firstRow(result);
  if (!row) return null;
  return {
    isSuperuser: row.is_superuser === true,
    isMember: row.is_member === true,
    // A custom group counts as member; no org-scope group row, as guest.
    orgRole: membershipOrgRole(row.has_group_row === true, typeof row.role === 'string' ? row.role : null),
    hasActiveAgentKey: row.has_agent_key === true,
  };
}

/**
 * The org a direct X-Agent-Key request acts in. A Bam session cookie whose
 * user is the key's user refines it (X-Org-Id, then the session's active
 * org, then the default membership; lib/bam-session.ts). Otherwise it is
 * the key user's default membership, then their first (users.org_id, the
 * home org, is never used as a membership). Returns null when no source
 * yields an org. Throws OrgMembershipError (a 403) when X-Org-Id names an
 * org the key user does not belong to.
 */
export async function resolveAgentKeyOrgId(
  request: FastifyRequest,
  keyUserId: string,
): Promise<string | null> {
  const identity = await resolveBamSessionIdentity(request, keyUserId);
  if (identity?.orgId) return identity.orgId;
  return resolveKeyUserOrgId(keyUserId);
}

/**
 * Applies the helpdesk agent rule to the user behind a verified X-Agent-Key
 * in the org the request acts in. Sends the refusal and returns false when
 * the request may not go on: 403 ORG_CONTEXT_REQUIRED when there is no org,
 * 403 FORBIDDEN when the user is not a helpdesk agent there (a viewer or
 * guest, someone with no membership in it, an inactive user). Returns true
 * when the caller is a helpdesk agent of orgId.
 */
export async function ensureAgentKeyUserIsHelpdeskAgent(
  request: FastifyRequest,
  reply: FastifyReply,
  keyUserId: string,
  orgId: string | null,
): Promise<boolean> {
  if (!orgId) {
    reply.status(403).send({
      error: {
        code: 'ORG_CONTEXT_REQUIRED',
        message:
          'Organization context is required. Authenticate with a Bam session cookie or use an agent key linked to a user with an org.',
        details: [],
        request_id: request.id,
      },
    });
    return false;
  }
  const facts = await loadHelpdeskAgentFacts(keyUserId, orgId);
  if (!facts || !isHelpdeskAgent(facts)) {
    reply.status(403).send({
      error: {
        code: 'FORBIDDEN',
        message: HELPDESK_AGENT_REQUIRED_MESSAGE,
        details: [],
        request_id: request.id,
      },
    });
    return false;
  }
  return true;
}
