/**
 * Helpdesk agent check for the Bam helpdesk proxy
 * (routes/internal-helpdesk.routes.ts: GET /internal/helpdesk/queue,
 * GET /tickets/:id, POST /tickets/:id/messages).
 *
 * The rule itself (who is a helpdesk agent in an org) lives in
 * packages/shared/src/helpdesk-agent.ts and is shared with helpdesk-api,
 * which applies it again to every proxied call. This module only supplies
 * the facts for the caller's active org from request.user (role, SuperUser)
 * and, when the rule needs it, whether the caller holds a live helpdesk
 * agent key issued for that org.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql, type SQL } from 'drizzle-orm';
import {
  isHelpdeskAgent,
  HELPDESK_AGENT_REQUIRED_MESSAGE,
  type HelpdeskAgentFacts,
} from '@bigbluebam/shared';
import { db } from '../db/index.js';

function firstRow(result: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(result)) return result[0] as Record<string, unknown> | undefined;
  const rows = (result as { rows?: unknown } | null | undefined)?.rows;
  return Array.isArray(rows) ? (rows[0] as Record<string, unknown> | undefined) : undefined;
}

/**
 * SQL boolean: `userId` holds at least one helpdesk agent key issued for org
 * `orgId` (each a parameter value or a column reference) that is not
 * revoked and not expired (the same tests helpdesk-api applies when it
 * verifies a key). A key is issued for one org
 * (helpdesk_agent_api_keys.org_id, migration 0429) and counts only there; a
 * key with no org matches no org. The one place the Bam API encodes key
 * liveness; raw-SQL gates (activity-unified) embed it.
 */
export function liveHelpdeskAgentKeySql(userId: SQL | string, orgId: SQL | string): SQL {
  return sql`EXISTS (
          SELECT 1 FROM helpdesk_agent_api_keys k
          WHERE k.bbb_user_id = ${userId}
            AND k.org_id = ${orgId}
            AND (k.revoked_at IS NULL OR k.revoked_at > now())
            AND (k.expires_at IS NULL OR k.expires_at > now())
        )`;
}

/**
 * True when the user holds at least one helpdesk agent key for `orgId`
 * that is not revoked and not expired.
 */
export async function userHoldsActiveHelpdeskAgentKey(userId: string, orgId: string): Promise<boolean> {
  const result = await db.execute(sql`SELECT ${liveHelpdeskAgentKeySql(userId, orgId)} AS has_agent_key`);
  return firstRow(result)?.has_agent_key === true;
}

/**
 * Fastify preHandler: 403 unless request.user is a helpdesk agent in their
 * active org (request.user.org_id, the org the proxy names to helpdesk-api).
 * Viewers and guests are refused without a database round trip; owners,
 * admins and SuperUsers pass without one; members need a live agent key.
 */
export async function requireHelpdeskAgent(request: FastifyRequest, reply: FastifyReply) {
  const user = request.user;
  if (!user) {
    return reply.status(401).send({
      error: { code: 'UNAUTHORIZED', message: 'Sign in required', details: [], request_id: request.id },
    });
  }

  // request.user.org_id is always an org the auth plugin resolved for this
  // caller (a membership, or a SuperUser's viewed org), and user.role is the
  // role there.
  const base: Omit<HelpdeskAgentFacts, 'hasActiveAgentKey'> = {
    isSuperuser: user.is_superuser === true,
    isMember: true,
    orgRole: user.role ?? null,
  };

  let allowed: boolean;
  if (!isHelpdeskAgent({ ...base, hasActiveAgentKey: true })) {
    allowed = false;
  } else if (isHelpdeskAgent({ ...base, hasActiveAgentKey: false })) {
    allowed = true;
  } else {
    // A member needs a key issued for this org: a key for another org they
    // belong to does not count here.
    allowed = await userHoldsActiveHelpdeskAgentKey(user.id, user.org_id);
  }

  if (!allowed) {
    return reply.status(403).send({
      error: {
        code: 'FORBIDDEN',
        message: HELPDESK_AGENT_REQUIRED_MESSAGE,
        details: [],
        request_id: request.id,
      },
    });
  }
}
