/**
 * Whether a service account may still act in an org.
 *
 * A service account (users.kind 'service' or 'agent') is an org member with
 * the member role, and whoever created it holds its API key. It must not
 * act with more reach than the person behind it, so it may act in an org
 * only while its creator (users.created_by) is a member, admin or owner
 * there, or a SuperUser. When the creator is itself a service account the
 * rule follows the chain up to a person. Accounts with no recorded creator
 * were minted by the CLI or bootstrap and are not limited by this rule.
 *
 * This matters for accounts a viewer or guest created before they were
 * refused that, and for creators later demoted to viewer or guest: those
 * accounts stop receiving events (event-visibility preflight), stop passing
 * every can_access check, and can no longer manage a runner webhook (their
 * own, or one whose account they created).
 *
 * This module is the one place that encodes the rule for the api. It is
 * used by visibility.service.ts (loadAsker, so every preflight and the
 * org-level check bolt-api makes before delivering any event) and by
 * agent-webhook.service.ts (a runner managing its own webhook).
 */

import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users } from '../db/schema/users.js';
import { resolveUserOrgRole } from './role-resolver.js';

const MEMBER_OR_ABOVE: ReadonlySet<string> = new Set(['member', 'admin', 'owner']);
const MAX_CREATOR_CHAIN = 5;

export interface StandingAccount {
  kind: string | null;
  created_by: string | null;
}

/**
 * True when `account` may act in `orgId` as far as its creator is
 * concerned. Human accounts, and service accounts without a recorded
 * creator, always pass.
 */
export async function serviceAccountCreatorAllows(
  account: StandingAccount,
  orgId: string,
): Promise<boolean> {
  // A service account can itself create service accounts, so follow the
  // chain of creators: every link must be a member or above (or a
  // SuperUser), and a service-account link must itself be in standing.
  let current: StandingAccount = account;
  const seen = new Set<string>();
  for (let depth = 0; depth < MAX_CREATOR_CHAIN; depth++) {
    if (!current.kind || current.kind === 'human') return true;
    if (!current.created_by) return true;
    if (seen.has(current.created_by)) return false;
    seen.add(current.created_by);

    const [creator] = await db
      .select({
        id: users.id,
        is_superuser: users.is_superuser,
        kind: users.kind,
        created_by: users.created_by,
      })
      .from(users)
      .where(eq(users.id, current.created_by))
      .limit(1);
    if (!creator) return false;
    if (creator.is_superuser) return true;

    const role = await resolveUserOrgRole(creator.id, orgId);
    if (role === null || !MEMBER_OR_ABOVE.has(role)) return false;
    current = { kind: creator.kind, created_by: creator.created_by };
  }
  // A chain this long is not something the product creates; refuse it.
  return false;
}

/** serviceAccountCreatorAllows for a user id (loads kind and created_by). */
export async function serviceAccountUserAllowed(userId: string, orgId: string): Promise<boolean> {
  const [row] = await db
    .select({ kind: users.kind, created_by: users.created_by })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) return false;
  return serviceAccountCreatorAllows(row, orgId);
}
