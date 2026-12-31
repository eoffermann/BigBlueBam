/**
 * Facts for the helpdesk agent rule (packages/shared/src/helpdesk-agent.ts)
 * read straight from the database, and the check itself, for both ways in
 * to the agent routes:
 *   - Bam-proxied calls (routes/agent.routes.ts tryInternalProxyAuth). The
 *     Bam API checks the same rule before it forwards; this side re-derives
 *     every fact rather than trusting the forwarded headers.
 *   - direct X-Agent-Key calls (routes/agent.routes.ts requireAgentAuth and
 *     lib/agent-auth.ts requireAgentAuth, used by routes/dedupe.routes.ts).
 *     A valid key proves who the caller is and names the one org it was
 *     issued for; the request acts in that org only, and the rule then
 *     decides whether they may work its queue (authorizeAgentKeyOrg).
 *
 * Org role comes from account_group_memberships -> permission_groups
 * .legacy_role, the same source the Bam API and lib/helpdesk-admin-auth.ts
 * use. Memberships in soft-deleted orgs do not count. A live agent key for
 * an org is a helpdesk_agent_api_keys row whose org_id is that org
 * (migration 0429) and that is not revoked and not expired, the same tests
 * lib/agent-auth.ts applies when it verifies a key. A key with no org
 * counts in no org.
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
import { getRequestedOrgId } from './bam-session.js';

/** A helpdesk agent key that verified (lib/agent-auth.ts verifyAgentApiKey). */
export interface VerifiedAgentKey {
  keyId: string;
  /** The Bam user who holds the key. */
  userId: string;
  /** The org the key was issued for; null for a pre-0429 key with no org. */
  orgId: string | null;
}

export const AGENT_KEY_NO_ORG_MESSAGE =
  'This helpdesk agent key was not issued for an organization and works in none. Ask a platform operator to issue a new key for your organization.';

export const AGENT_KEY_OTHER_ORG_MESSAGE =
  'This helpdesk agent key was issued for a different organization. Use a key issued for the organization you are working in.';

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
                   AND k.org_id = ${orgId}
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
 * The org a direct X-Agent-Key request acts in, and whether it may go on.
 * The org is the one the key was issued for (helpdesk_agent_api_keys
 * .org_id); a Bam session cookie or a default membership never moves the
 * request to another org. Sends the refusal and returns null when:
 *   - the key has no org (403 AGENT_KEY_NO_ORG): it works in no org;
 *   - X-Org-Id names another org (403 FORBIDDEN): a key for org A is
 *     refused in org B even when its user belongs to B;
 *   - the key's user is not a helpdesk agent of the key's org (403
 *     FORBIDDEN; ensureAgentKeyUserIsHelpdeskAgent).
 * Returns the org otherwise.
 */
export async function authorizeAgentKeyOrg(
  request: FastifyRequest,
  reply: FastifyReply,
  key: VerifiedAgentKey,
): Promise<string | null> {
  const refuse = (code: string, message: string) => {
    reply.status(403).send({ error: { code, message, details: [], request_id: request.id } });
    return null;
  };
  if (!key.orgId) return refuse('AGENT_KEY_NO_ORG', AGENT_KEY_NO_ORG_MESSAGE);
  const requested = getRequestedOrgId(request);
  if (requested && requested !== key.orgId) return refuse('FORBIDDEN', AGENT_KEY_OTHER_ORG_MESSAGE);
  if (!(await ensureAgentKeyUserIsHelpdeskAgent(request, reply, key.userId, key.orgId))) return null;
  return key.orgId;
}

/**
 * Applies the helpdesk agent rule to the user behind a verified X-Agent-Key
 * in the org the request acts in. Sends the refusal and returns false when
 * the user is not a helpdesk agent there (403 FORBIDDEN: a viewer or guest,
 * someone with no membership in it, an inactive user, a member whose key is
 * for another org). Returns true when the caller is a helpdesk agent of
 * orgId.
 */
export async function ensureAgentKeyUserIsHelpdeskAgent(
  request: FastifyRequest,
  reply: FastifyReply,
  keyUserId: string,
  orgId: string,
): Promise<boolean> {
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
