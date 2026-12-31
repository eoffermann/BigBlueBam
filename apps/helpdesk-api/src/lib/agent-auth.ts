import type { FastifyRequest, FastifyReply } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import argon2 from 'argon2';
import { db } from '../db/index.js';
import { helpdeskAgentApiKeys } from '../db/schema/helpdesk-agent-api-keys.js';
import { users } from '../db/schema/bbb-refs.js';
import { authorizeAgentKeyOrg, type VerifiedAgentKey } from './helpdesk-agent-access.js';

/**
 * Verify a per-agent helpdesk API key (HB-28 + HB-49).
 *
 * The one place a helpdesk agent key is verified: routes/agent.routes.ts
 * requireAgentAuth, requireAgentAuth below (the dedupe route) and
 * lib/helpdesk-admin-auth.ts all call it.
 *
 *  - Token MUST be supplied via X-Agent-Key (Bearer collides with
 *    end-customer JWTs on other helpdesk routes).
 *  - Token prefix (first 8 chars) indexes into helpdesk_agent_api_keys;
 *    full token is Argon2id-verified against key_hash.
 *  - DoS mitigation: cap candidate verifications if a prefix has >3
 *    candidates (natural prefix collisions are vanishingly rare with
 *    an 8-char random prefix).
 *  - Always run argon2.verify before checking revoked/expired so timing
 *    doesn't leak whether a prefix corresponds to a live key.
 *
 * Returns the key (its id, the Bam user who holds it and the org it was
 * issued for, null for a pre-0429 key with no org) on success, or null on
 * any verification failure. Callers are responsible for translating null
 * into an HTTP response, and for acting only in the key's org
 * (lib/helpdesk-agent-access.ts authorizeAgentKeyOrg).
 */
export async function verifyAgentApiKey(
  request: FastifyRequest,
  token: string | undefined,
): Promise<VerifiedAgentKey | null> {
  if (!token || token.length < 9) return null;

  const prefix = token.slice(0, 8);

  const candidates = await db
    .select({
      id: helpdeskAgentApiKeys.id,
      bbb_user_id: helpdeskAgentApiKeys.bbb_user_id,
      org_id: helpdeskAgentApiKeys.org_id,
      key_hash: helpdeskAgentApiKeys.key_hash,
      expires_at: helpdeskAgentApiKeys.expires_at,
      revoked_at: helpdeskAgentApiKeys.revoked_at,
      user_is_active: users.is_active,
      // Agent kill switch: an org admin disabled this agent (see
      // agentDisabledBody in @bigbluebam/shared). Its key stops working here
      // too.
      agent_disabled: sql<boolean>`exists (select 1 from agent_policies ap where ap.agent_user_id = ${users.id} and ap.enabled = false)`,
    })
    .from(helpdeskAgentApiKeys)
    .innerJoin(users, eq(users.id, helpdeskAgentApiKeys.bbb_user_id))
    .where(eq(helpdeskAgentApiKeys.key_prefix, prefix))
    .limit(10);

  const verifyCandidates = candidates.length > 3 ? candidates.slice(0, 1) : candidates;
  if (candidates.length > 3) {
    request.log.warn(
      { prefix, candidate_count: candidates.length },
      'Suspicious number of helpdesk agent key candidates for prefix; limiting to first candidate',
    );
  }

  const now = new Date();
  for (const candidate of verifyCandidates) {
    // A malformed stored hash throws; treat that as a verification
    // failure so one corrupt row can't 500 every request that happens
    // to share its prefix.
    let valid = false;
    try {
      valid = await argon2.verify(candidate.key_hash, token);
    } catch (err) {
      request.log.warn({ err, candidate_id: candidate.id }, 'argon2.verify threw on agent key candidate; treating as invalid');
    }
    if (!valid) continue;
    if (candidate.revoked_at && new Date(candidate.revoked_at) <= now) continue;
    if (candidate.expires_at && new Date(candidate.expires_at) <= now) continue;
    if (!candidate.user_is_active) continue;
    if (candidate.agent_disabled) continue;

    // Fire-and-forget last_used_at update — don't block the response.
    db.update(helpdeskAgentApiKeys)
      .set({ last_used_at: now })
      .where(eq(helpdeskAgentApiKeys.id, candidate.id))
      .catch((err) => {
        request.log.warn({ err }, 'Failed to update helpdesk_agent_api_keys.last_used_at');
      });

    return { keyId: candidate.id, userId: candidate.bbb_user_id, orgId: candidate.org_id ?? null };
  }

  return null;
}

/**
 * The verified key user and the org a request acts in, recorded by
 * requireAgentAuth once it has checked the helpdesk agent rule there.
 * Kept off the request object so routes registered outside agent.routes.ts
 * (which owns the request decorators) can read it.
 */
const verifiedAgentKeyRequests = new WeakMap<FastifyRequest, { userId: string; orgId: string }>();

/**
 * The org requireAgentAuth checked the key's user is a helpdesk agent of,
 * or null when requireAgentAuth has not authorized this request.
 */
export function verifiedAgentKeyOrgId(request: FastifyRequest): string | null {
  return verifiedAgentKeyRequests.get(request)?.orgId ?? null;
}

/**
 * Fastify preHandler for agent routes outside agent.routes.ts. Rejects a
 * request without a valid per-agent helpdesk API key (401), then acts in
 * the org the key was issued for and applies the helpdesk agent rule
 * (packages/shared/src/helpdesk-agent.ts) there
 * (lib/helpdesk-agent-access.ts authorizeAgentKeyOrg), the same check
 * agent.routes.ts requireAgentAuth makes: 403 for a key with no org, for
 * X-Org-Id naming another org, and for a viewer or guest of the key's org.
 * Read the checked org with verifiedAgentKeyOrgId.
 */
export async function requireAgentAuth(request: FastifyRequest, reply: FastifyReply) {
  const token = request.headers['x-agent-key'] as string | undefined;
  const key = await verifyAgentApiKey(request, token);
  if (!key) {
    return reply.status(401).send({
      error: {
        code: 'UNAUTHORIZED',
        message: token ? 'Invalid agent API key' : 'Missing or malformed X-Agent-Key header',
        details: [],
        request_id: request.id,
      },
    });
  }
  const orgId = await authorizeAgentKeyOrg(request, reply, key);
  if (!orgId) return reply;
  verifiedAgentKeyRequests.set(request, { userId: key.userId, orgId });
}
