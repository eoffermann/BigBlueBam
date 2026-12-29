/**
 * Run credentials for Bolt automation actions.
 *
 * A Bolt automation's MCP-tool actions run through the worker and the MCP
 * server's internal /tools/call route. They act as the automation owner, in
 * the automation org, with no more rights than the owner has there. This
 * module is the one place that decides who an automation acts as and mints
 * the short-lived credential for it:
 *
 *   - The credential is an ordinary api key row for the owner, pinned to the
 *     automation org (api_keys.org_id), with a scope no wider than the
 *     owner's role in that org, expiring after RUN_CREDENTIAL_TTL_SECONDS.
 *     The api and every satellite already know how to authenticate it.
 *   - It is minted per execution and revoked when the execution ends.
 *   - The owner must still be an active member of the automation org.
 *
 * A platform SuperUser's credential carries SuperUser powers. Org admins can
 * edit any automation in their org, so a SuperUser-owned automation that
 * someone else changed last does not run; its owner saves it again, or the
 * editor duplicates it as their own.
 */
import { randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { apiKeys } from '../db/schema/api-keys.js';
import { users } from '../db/schema/users.js';
import { organizationMemberships } from '../db/schema/organization-memberships.js';
import { organizations } from '../db/schema/organizations.js';
import { resolveUserOrgRole } from './role-resolver.js';

/** Name stamped on every run credential row; also the revoke/purge filter. */
export const RUN_CREDENTIAL_KEY_NAME = 'Bolt automation run (temporary)';
/** Lifetime of one run credential. The worker re-mints before it runs out. */
export const RUN_CREDENTIAL_TTL_SECONDS = 15 * 60;

export type RunCredentialScope = 'read' | 'read_write' | 'admin';

export interface RunIdentityFacts {
  automation: {
    id: string;
    org_id: string;
    created_by: string | null;
    updated_by: string | null;
  } | null;
  owner: {
    id: string;
    is_active: boolean;
    is_superuser: boolean;
  } | null;
  /** The owner has a membership in the automation org and the org is not deleted. */
  ownerIsMember: boolean;
  /** The owner's role in the automation org (null when no group row exists). */
  ownerRole: string | null;
}

export type RunIdentityDecision =
  | { ok: true; userId: string; orgId: string; scope: RunCredentialScope }
  | { ok: false; status: 403 | 404; code: string; message: string };

/** The widest key scope a role may hold. The role itself still gates every route. */
export function scopeForRole(role: string): RunCredentialScope {
  if (role === 'owner' || role === 'admin') return 'admin';
  if (role === 'member') return 'read_write';
  return 'read';
}

/**
 * Decide who an automation's actions act as. Pure, so every rule is
 * unit-tested without a database.
 */
export function decideRunIdentity(
  requestedOrgId: string,
  facts: RunIdentityFacts,
): RunIdentityDecision {
  const { automation, owner } = facts;
  if (!automation) {
    return { ok: false, status: 404, code: 'AUTOMATION_NOT_FOUND', message: 'Automation not found' };
  }
  if (automation.org_id !== requestedOrgId) {
    return {
      ok: false,
      status: 403,
      code: 'ORG_MISMATCH',
      message: 'The automation does not belong to the requested org',
    };
  }
  if (!automation.created_by || !owner || owner.id !== automation.created_by) {
    return {
      ok: false,
      status: 403,
      code: 'OWNER_NOT_FOUND',
      message: 'The automation owner no longer exists',
    };
  }
  if (!owner.is_active) {
    return {
      ok: false,
      status: 403,
      code: 'OWNER_INACTIVE',
      message: 'The automation owner is deactivated, so its actions do not run',
    };
  }
  if (!facts.ownerIsMember) {
    return {
      ok: false,
      status: 403,
      code: 'OWNER_NOT_MEMBER',
      message: 'The automation owner is no longer a member of its org, so its actions do not run',
    };
  }
  if (
    owner.is_superuser &&
    automation.updated_by !== null &&
    automation.updated_by !== automation.created_by
  ) {
    return {
      ok: false,
      status: 403,
      code: 'SUPERUSER_OWNER_CHANGED_BY_OTHER',
      message:
        'This automation belongs to a platform SuperUser and was last changed by someone else. ' +
        'Its actions run again once its owner saves it, or duplicate it to run it as yourself.',
    };
  }
  return {
    ok: true,
    userId: owner.id,
    orgId: automation.org_id,
    scope: scopeForRole(facts.ownerRole ?? 'member'),
  };
}

/** Load everything decideRunIdentity needs for one automation. */
export async function loadRunIdentityFacts(automationId: string): Promise<RunIdentityFacts> {
  // bolt_automations is owned by bolt-api; the api reads it by SQL rather
  // than declaring a second Drizzle schema for it.
  const rows = (await db.execute(sql`
    SELECT id, org_id, created_by, updated_by
    FROM bolt_automations
    WHERE id = ${automationId}
    LIMIT 1
  `)) as unknown as Array<{
    id: string;
    org_id: string;
    created_by: string | null;
    updated_by: string | null;
  }>;
  const automation = rows[0] ?? null;
  if (!automation || !automation.created_by) {
    return { automation, owner: null, ownerIsMember: false, ownerRole: null };
  }

  const [owner] = await db
    .select({ id: users.id, is_active: users.is_active, is_superuser: users.is_superuser })
    .from(users)
    .where(eq(users.id, automation.created_by))
    .limit(1);
  if (!owner) {
    return { automation, owner: null, ownerIsMember: false, ownerRole: null };
  }

  const [membership] = await db
    .select({ org_id: organizationMemberships.org_id })
    .from(organizationMemberships)
    .innerJoin(organizations, eq(organizations.id, organizationMemberships.org_id))
    .where(
      and(
        eq(organizationMemberships.user_id, owner.id),
        eq(organizationMemberships.org_id, automation.org_id),
        isNull(organizations.deleted_at),
      ),
    )
    .limit(1);

  const ownerRole = membership ? await resolveUserOrgRole(owner.id, automation.org_id) : null;

  return { automation, owner, ownerIsMember: Boolean(membership), ownerRole };
}

export interface MintedRunCredential {
  token: string;
  keyId: string;
  expiresAt: Date;
}

/** Mint the short-lived key for an allowed decision. */
export async function mintRunCredential(
  decision: Extract<RunIdentityDecision, { ok: true }>,
): Promise<MintedRunCredential> {
  // Drop this owner's expired run credentials (a worker that died mid-run
  // never revoked its key). Expired keys already fail authentication.
  await db
    .delete(apiKeys)
    .where(
      and(
        eq(apiKeys.user_id, decision.userId),
        eq(apiKeys.name, RUN_CREDENTIAL_KEY_NAME),
        lt(apiKeys.expires_at, new Date()),
      ),
    );

  // Same shape as a user-created key (api-key.routes.ts): random base64url,
  // first 8 characters stored as the lookup prefix.
  const token = randomBytes(32).toString('base64url');
  const keyHash = await argon2.hash(token);
  const expiresAt = new Date(Date.now() + RUN_CREDENTIAL_TTL_SECONDS * 1000);

  const [row] = await db
    .insert(apiKeys)
    .values({
      user_id: decision.userId,
      org_id: decision.orgId,
      name: RUN_CREDENTIAL_KEY_NAME,
      key_hash: keyHash,
      key_prefix: token.slice(0, 8),
      scope: decision.scope,
      project_ids: null,
      expires_at: expiresAt,
    })
    .returning({ id: apiKeys.id });

  return { token, keyId: row!.id, expiresAt };
}

/** Revoke one run credential. Only run credentials can be removed here. */
export async function revokeRunCredential(keyId: string): Promise<boolean> {
  const deleted = await db
    .delete(apiKeys)
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.name, RUN_CREDENTIAL_KEY_NAME)))
    .returning({ id: apiKeys.id });
  return deleted.length > 0;
}
