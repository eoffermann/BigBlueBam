/**
 * Revoking helpdesk agent keys (helpdesk_agent_api_keys, owned by
 * helpdesk-api) when the membership they stand on goes away.
 *
 * A key is issued for one org (helpdesk_agent_api_keys.org_id, migration
 * 0429) and designates its holder a helpdesk agent there. Removing the
 * holder from that org revokes the key, so adding them back later does not
 * bring the designation back with it: an operator issues a new key if the
 * re-added member should be an agent again. Every membership-removal path
 * calls this:
 *   - role-resolver.ts revokeOrgMembership (member removal, guest removal,
 *     SuperUser removal of a membership): the key for that org;
 *   - platform.routes.ts org delete (a soft delete, so the org_id foreign
 *     key's ON DELETE CASCADE never fires): every key for the org;
 *   - user-deletion.service.ts: every key the user holds.
 * Deactivating an account (account-disable.ts) keeps its memberships, and
 * helpdesk-api already refuses the key of an inactive user, so it keeps
 * the keys too: reactivation restores both together.
 *
 * Revocation is soft (revoked_at = now()), matching
 * `cli revoke-helpdesk-agent-key`; only keys still live are touched, so a
 * key's original revocation time is kept. Liveness is the rule in
 * middleware/require-helpdesk-agent.ts liveHelpdeskAgentKeySql.
 */
import { sql, type SQL } from 'drizzle-orm';

interface ExecutesSql {
  execute: (query: SQL) => Promise<unknown>;
}

export type HelpdeskAgentKeyScope =
  | { userId: string; orgId: string }
  | { userId: string; orgId?: undefined }
  | { userId?: undefined; orgId: string };

export async function revokeHelpdeskAgentKeys(tx: ExecutesSql, scope: HelpdeskAgentKeyScope): Promise<void> {
  const conditions: SQL[] = [];
  if (scope.userId) conditions.push(sql`bbb_user_id = ${scope.userId}`);
  if (scope.orgId) conditions.push(sql`org_id = ${scope.orgId}`);
  if (conditions.length === 0) throw new Error('revokeHelpdeskAgentKeys needs a user, an org, or both');
  await tx.execute(sql`
    UPDATE helpdesk_agent_api_keys
       SET revoked_at = now()
     WHERE ${sql.join(conditions, sql` AND `)}
       AND (revoked_at IS NULL OR revoked_at > now())`);
}
