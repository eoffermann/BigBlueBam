import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import argon2 from 'argon2';
import {
  API_KEY_CANDIDATE_FETCH_LIMIT,
  LegacyApiKeyAttempts,
  apiKeyLookupHash,
  apiKeyPrefix,
  matchApiKey,
} from '@bigbluebam/shared';
import { db } from '../db/index.js';
import { apiKeys } from '../db/schema/api-keys.js';
import { users } from '../db/schema/users.js';
import { agentPolicies } from '../db/schema/agent-policies.js';

/**
 * Legacy key rows (minted before key_lookup existed) each token already
 * failed against. A failing token costs at most API_KEY_LEGACY_VERIFY_MAX
 * Argon2 checks per request and none once every legacy row was checked; it
 * never blocks another token, whatever address it comes from.
 */
export const legacyApiKeyAttempts = new LegacyApiKeyAttempts();

interface LogLike {
  warn: (obj: unknown, msg?: string) => void;
}

/**
 * Find the API key a Bearer (or iCal) token authenticates as, applying the
 * shared rules in @bigbluebam/shared (matchApiKey): one row by key_lookup,
 * or a bounded check of usable legacy rows. Records last use, and fills in
 * key_lookup for a legacy key on its first successful use.
 */
export async function findApiKeyForToken(token: string, opts: { log?: LogLike } = {}) {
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
        kind: users.kind,
      },
      // Agent kill switch: an org admin disabled this agent's policy.
      agent_disabled: sql<boolean>`exists (select 1 from ${agentPolicies} where ${agentPolicies.agent_user_id} = ${users.id} and ${agentPolicies.enabled} = false)`,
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
    // A malformed stored hash is a failed check, never a 500 for every
    // request that shares its prefix.
    onVerifyError: (err, keyId) =>
      opts.log?.warn({ err, api_key_id: keyId }, 'argon2.verify threw on api key candidate; treating as invalid'),
  });
  if (!match) return null;

  const usedAt = new Date();
  db.update(apiKeys)
    .set(match.legacy ? { last_used_at: usedAt, key_lookup: lookup } : { last_used_at: usedAt })
    .where(eq(apiKeys.id, match.candidate.apiKey.id))
    .catch((err) => {
      opts.log?.warn({ err }, 'Failed to update api_keys.last_used_at');
    });
  return match.candidate;
}

/**
 * Remove a user's rotated keys whose grace window has ended. They no longer
 * authenticate; this keeps them out of the table and the key lists.
 */
export async function deleteExpiredPredecessors(userId: string, now: Date = new Date()): Promise<void> {
  await db
    .delete(apiKeys)
    .where(
      and(
        eq(apiKeys.user_id, userId),
        sql`${apiKeys.rotated_at} IS NOT NULL`,
        sql`${apiKeys.rotation_grace_expires_at} <= ${now.toISOString()}::timestamptz`,
      ),
    );
}
