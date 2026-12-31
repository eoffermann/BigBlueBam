/**
 * Run credentials for Bolt automation actions.
 *
 * A Bolt automation's MCP-tool actions run through the worker and the MCP
 * server's internal /tools/call route. This module is the one place that
 * decides who an automation's actions act as, and mints the short-lived
 * credential for it.
 *
 * Who the actions act as: the person who last wrote the automation's
 * trigger, conditions or actions (bolt_automations.actions_updated_by; the
 * creator for rows that predate that column). The actions are that person's
 * choice, so they run with that person's rights and are recorded as theirs:
 *
 *   - An org admin who edits a member's automation makes it act as the admin,
 *     not as the member. An admin who edits an org owner's or a platform
 *     SuperUser's automation makes it act as the admin, so the owner's role
 *     and SuperUser powers are used only for actions the owner wrote.
 *   - Renaming, enabling or disabling an automation does not change who it
 *     acts as (bolt-api writes actions_updated_by only on create, on a save
 *     that changes the trigger, conditions or actions, and on a restore).
 *
 * The credential is an ordinary api key row for that person, pinned to the
 * automation org (api_keys.org_id), with a scope no wider than their role in
 * that org, expiring after RUN_CREDENTIAL_TTL_SECONDS. The api and every
 * satellite already know how to authenticate it. It is minted only for an
 * execution of that automation that is running now, and revoked when the
 * execution ends. The person must still be an active member of the org.
 */
import { randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import { apiKeyStorageFields } from '@bigbluebam/shared';
import { db } from '../db/index.js';
import { apiKeys } from '../db/schema/api-keys.js';
import { users } from '../db/schema/users.js';
import { organizationMemberships } from '../db/schema/organization-memberships.js';
import { organizations } from '../db/schema/organizations.js';
import { resolveMembershipRole } from './role-resolver.js';
import { RUN_CREDENTIAL_KEY_NAME } from '../lib/run-credential-name.js';

// The reserved name stamped on every run credential row. Users cannot give
// one of their own keys this name, so it identifies run credentials in the
// key lists, the revoke route and the purge.
export { RUN_CREDENTIAL_KEY_NAME, isRunCredentialKeyName } from '../lib/run-credential-name.js';

/** Lifetime of one run credential. The worker re-mints before it runs out. */
export const RUN_CREDENTIAL_TTL_SECONDS = 15 * 60;
/**
 * A credential is minted only for an execution that started at most this
 * long ago. Executions normally finish in seconds; the bound keeps an
 * execution row that was left in 'running' (a worker that died mid-run) from
 * counting as current forever. A long run re-mints within this window.
 */
export const RUN_CREDENTIAL_MAX_EXECUTION_AGE_MS = 2 * 60 * 60 * 1000;

export type RunCredentialScope = 'read' | 'read_write' | 'admin';

export interface RunIdentityFacts {
  automation: {
    id: string;
    org_id: string;
    created_by: string | null;
    actions_updated_by: string | null;
  } | null;
  /** The execution the credential is for, as stored in bolt_executions. */
  execution: {
    automation_id: string;
    status: string;
    started_at: Date;
  } | null;
  /** The person the actions act as (see the module comment). */
  runAs: {
    id: string;
    is_active: boolean;
    is_superuser: boolean;
  } | null;
  /** runAs has a membership in the automation org and the org is not deleted. */
  runAsIsMember: boolean;
  /**
   * runAs's role in the automation org (resolveMembershipRole: a custom
   * group is 'member'); null when no group row exists, which runs as a
   * guest (read scope).
   */
  runAsRole: string | null;
}

export interface RunIdentityRequest {
  orgId: string;
  executionId: string;
}

export type RunIdentityDecision =
  | {
      ok: true;
      userId: string;
      orgId: string;
      scope: RunCredentialScope;
      /** The automation creator, for the audit log. */
      ownerId: string | null;
    }
  | { ok: false; status: 403 | 404; code: string; message: string };

/** The widest key scope a role may hold. The role itself still gates every route. */
export function scopeForRole(role: string): RunCredentialScope {
  if (role === 'owner' || role === 'admin') return 'admin';
  if (role === 'member') return 'read_write';
  return 'read';
}

/** Who an automation's actions act as: whoever last wrote them. */
export function runAsUserId(
  automation: NonNullable<RunIdentityFacts['automation']>,
): string | null {
  return automation.actions_updated_by ?? automation.created_by;
}

/**
 * Decide who an automation's actions act as, for one running execution.
 * Pure, so every rule is unit-tested without a database.
 */
export function decideRunIdentity(
  request: RunIdentityRequest,
  facts: RunIdentityFacts,
  nowMs: number = Date.now(),
): RunIdentityDecision {
  const { automation, execution, runAs } = facts;
  if (!automation) {
    return { ok: false, status: 404, code: 'AUTOMATION_NOT_FOUND', message: 'Automation not found' };
  }
  if (automation.org_id !== request.orgId) {
    return {
      ok: false,
      status: 403,
      code: 'ORG_MISMATCH',
      message: 'The automation does not belong to the requested org',
    };
  }
  if (!execution || execution.automation_id !== automation.id) {
    return {
      ok: false,
      status: 403,
      code: 'EXECUTION_NOT_FOUND',
      message: 'No execution of this automation matches the request',
    };
  }
  if (
    execution.status !== 'running' ||
    nowMs - execution.started_at.getTime() > RUN_CREDENTIAL_MAX_EXECUTION_AGE_MS
  ) {
    return {
      ok: false,
      status: 403,
      code: 'EXECUTION_NOT_RUNNING',
      message: 'The execution is not running, so no credential is issued for it',
    };
  }
  const runAsId = runAsUserId(automation);
  if (!runAsId || !runAs || runAs.id !== runAsId) {
    return {
      ok: false,
      status: 403,
      code: 'RUN_AS_USER_NOT_FOUND',
      message:
        'The person who last changed this automation no longer exists, so its actions do not run. ' +
        'Save the automation again to run it as yourself.',
    };
  }
  if (!runAs.is_active) {
    return {
      ok: false,
      status: 403,
      code: 'RUN_AS_USER_INACTIVE',
      message:
        'The person who last changed this automation is deactivated, so its actions do not run. ' +
        'Save the automation again to run it as yourself.',
    };
  }
  if (!facts.runAsIsMember) {
    return {
      ok: false,
      status: 403,
      code: 'RUN_AS_USER_NOT_MEMBER',
      message:
        'The person who last changed this automation is no longer a member of its org, so its actions do not run. ' +
        'Save the automation again to run it as yourself.',
    };
  }
  return {
    ok: true,
    userId: runAs.id,
    orgId: automation.org_id,
    scope: scopeForRole(facts.runAsRole ?? 'guest'),
    ownerId: automation.created_by,
  };
}

/** Load everything decideRunIdentity needs for one automation and execution. */
export async function loadRunIdentityFacts(
  automationId: string,
  executionId: string,
): Promise<RunIdentityFacts> {
  // bolt_automations and bolt_executions are owned by bolt-api; the api reads
  // them by SQL rather than declaring a second Drizzle schema for them.
  const rows = (await db.execute(sql`
    SELECT id, org_id, created_by, actions_updated_by
    FROM bolt_automations
    WHERE id = ${automationId}
    LIMIT 1
  `)) as unknown as Array<{
    id: string;
    org_id: string;
    created_by: string | null;
    actions_updated_by: string | null;
  }>;
  const automation = rows[0] ?? null;

  const execRows = (await db.execute(sql`
    SELECT automation_id, status, started_at
    FROM bolt_executions
    WHERE id = ${executionId}
    LIMIT 1
  `)) as unknown as Array<{ automation_id: string; status: string; started_at: Date | string }>;
  const execRow = execRows[0];
  const execution = execRow
    ? {
        automation_id: execRow.automation_id,
        status: execRow.status,
        started_at: new Date(execRow.started_at),
      }
    : null;

  const none = { automation, execution, runAs: null, runAsIsMember: false, runAsRole: null };
  const runAsId = automation ? runAsUserId(automation) : null;
  if (!automation || !runAsId) return none;

  const [runAs] = await db
    .select({ id: users.id, is_active: users.is_active, is_superuser: users.is_superuser })
    .from(users)
    .where(eq(users.id, runAsId))
    .limit(1);
  if (!runAs) return none;

  const [membership] = await db
    .select({ org_id: organizationMemberships.org_id })
    .from(organizationMemberships)
    .innerJoin(organizations, eq(organizations.id, organizationMemberships.org_id))
    .where(
      and(
        eq(organizationMemberships.user_id, runAs.id),
        eq(organizationMemberships.org_id, automation.org_id),
        isNull(organizations.deleted_at),
      ),
    )
    .limit(1);

  const runAsRole = membership ? await resolveMembershipRole(runAs.id, automation.org_id) : null;

  return { automation, execution, runAs, runAsIsMember: Boolean(membership), runAsRole };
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
  // Drop every expired run credential (a worker that died mid-run never
  // revoked its key). Expired keys already fail authentication; this keeps
  // them out of the tables.
  await db
    .delete(apiKeys)
    .where(and(eq(apiKeys.name, RUN_CREDENTIAL_KEY_NAME), lt(apiKeys.expires_at, new Date())));

  // Same shape as a user-created key (api-key.routes.ts): random base64url,
  // stored with its 8-char prefix and its key_lookup hash.
  const token = randomBytes(32).toString('base64url');
  const keyHash = await argon2.hash(token);
  const storage = await apiKeyStorageFields(token);
  const expiresAt = new Date(Date.now() + RUN_CREDENTIAL_TTL_SECONDS * 1000);

  const [row] = await db
    .insert(apiKeys)
    .values({
      user_id: decision.userId,
      org_id: decision.orgId,
      name: RUN_CREDENTIAL_KEY_NAME,
      key_hash: keyHash,
      key_prefix: storage.key_prefix,
      key_lookup: storage.key_lookup,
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
