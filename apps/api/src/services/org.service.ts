import { eq, and, sql, inArray, desc, lt, or, isNull, ne } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import type Redis from 'ioredis';
import { db } from '../db/index.js';
import { cacheGetOrSet, cacheInvalidate, CACHE_KEYS } from '../lib/cache.js';
import { organizations } from '../db/schema/organizations.js';
import { users } from '../db/schema/users.js';
import { organizationMemberships } from '../db/schema/organization-memberships.js';
import { sessions } from '../db/schema/sessions.js';
import { projects } from '../db/schema/projects.js';
import { projectMemberships } from '../db/schema/project-memberships.js';
import { apiKeys } from '../db/schema/api-keys.js';
import { activityLog } from '../db/schema/activity-log.js';
import { accountGroupMemberships, permissionGroups } from '../db/schema/permissions.js';
import { orgMemberInvitations } from '../db/schema/org-member-invitations.js';
import { resolveMembershipRole, resolveUserOrgRole, revokeOrgMembership, setUserOrgRole } from './role-resolver.js';
import { invalidatePermissionsForUser, invalidatePermissionsForUsers } from './permissions.service.js';
import { generatePassword } from './password-generator.service.js';
import { refreshPermissionContext } from './permission-context-refresh.js';
import { checkAdminDeletionEligibility } from './user-deletion.service.js';
import { checkRankAbove, ROLE_HIERARCHY } from './role-rank.js';
import { isOrgPrivileged, orgRoleWithin } from './org-permissions.js';
import { disableAccountValues } from './account-disable.js';
import { RUN_CREDENTIAL_KEY_NAME } from '../lib/run-credential-name.js';
import { apiKeyStorageFields } from '@bigbluebam/shared';

/**
 * The columns of a users row that member-management responses may carry.
 * password_hash, email_verification_token and pending_email are left out on
 * purpose: the hash and token are credentials of the member's GLOBAL account
 * (they guard every org the member belongs to), and an admin has no need for
 * them. Every service function here that returns a users row goes through
 * this projection.
 */
export const publicUserColumns = {
  id: users.id,
  org_id: users.org_id,
  email: users.email,
  display_name: users.display_name,
  avatar_url: users.avatar_url,
  timezone: users.timezone,
  is_active: users.is_active,
  is_superuser: users.is_superuser,
  kind: users.kind,
  email_verified: users.email_verified,
  force_password_change: users.force_password_change,
  last_seen_at: users.last_seen_at,
  disabled_at: users.disabled_at,
  created_at: users.created_at,
  updated_at: users.updated_at,
};

type FullUserRow = typeof users.$inferSelect;
export type PublicUser = Pick<FullUserRow, keyof typeof publicUserColumns>;

/** Copy only the public columns of a users row (see publicUserColumns). */
export function toPublicUser(row: Partial<FullUserRow> & Pick<FullUserRow, 'id'>): PublicUser {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(publicUserColumns)) {
    if (key in row) out[key] = (row as Record<string, unknown>)[key];
  }
  return out as PublicUser;
}

export async function getOrganization(orgId: string) {
  const [org] = await db
    .select()
    .from(organizations)
    // Soft-deleted orgs (migration 0191) are invisible to every read path.
    .where(and(eq(organizations.id, orgId), isNull(organizations.deleted_at)))
    .limit(1);

  return org ?? null;
}

// In-process fallback cache for callers that don't have a Redis client
// handy (e.g. CLI entry points). The Redis path below is preferred and is
// used by every authenticated request route via fastify.redis.
type CachedOrg = Awaited<ReturnType<typeof getOrganization>>;
const orgCache = new Map<string, { data: NonNullable<CachedOrg>; expires: number }>();
const CACHE_TTL_MS = 30_000; // 30 seconds
const ORG_REDIS_TTL_SECONDS = 60;

export async function getOrganizationCached(
  orgIdOrRedis: string | Redis,
  maybeOrgId?: string,
) {
  // Overload: `getOrganizationCached(orgId)` keeps the in-process path;
  // `getOrganizationCached(redis, orgId)` uses the shared Redis cache.
  if (typeof orgIdOrRedis === 'string') {
    const orgId = orgIdOrRedis;
    const cached = orgCache.get(orgId);
    if (cached && cached.expires > Date.now()) {
      return cached.data;
    }
    const org = await getOrganization(orgId);
    if (org) {
      orgCache.set(orgId, { data: org, expires: Date.now() + CACHE_TTL_MS });
    }
    return org;
  }

  const redis = orgIdOrRedis;
  const orgId = maybeOrgId!;
  return cacheGetOrSet(redis, CACHE_KEYS.orgSettings(orgId), ORG_REDIS_TTL_SECONDS, () =>
    getOrganization(orgId),
  );
}

export function invalidateOrgCache(orgId: string, redis?: Redis) {
  orgCache.delete(orgId);
  if (redis) {
    void cacheInvalidate(redis, CACHE_KEYS.orgSettings(orgId));
  }
}

export async function updateOrganization(
  orgId: string,
  data: { name?: string; logo_url?: string | null; settings?: Record<string, unknown> },
) {
  const updateValues: Record<string, unknown> = { updated_at: new Date() };
  if (data.name !== undefined) updateValues.name = data.name;
  if (data.logo_url !== undefined) updateValues.logo_url = data.logo_url;
  if (data.settings !== undefined) updateValues.settings = data.settings;

  const [org] = await db
    .update(organizations)
    .set(updateValues)
    .where(eq(organizations.id, orgId))
    .returning();

  invalidateOrgCache(orgId);

  return org ?? null;
}

export async function listOrgMembers(orgId: string) {
  // Source of truth is organization_memberships joined with the
  // account_group_memberships → permission_groups path (Wave E.F). Each
  // member's per-org role is resolved from the org-scope group row.
  const result = await db
    .select({
      id: users.id,
      email: users.email,
      display_name: users.display_name,
      avatar_url: users.avatar_url,
      role: permissionGroups.legacy_role,
      is_active: users.is_active,
      created_at: users.created_at,
      last_seen_at: users.last_seen_at,
      version: organizationMemberships.version,
    })
    .from(organizationMemberships)
    .innerJoin(users, eq(organizationMemberships.user_id, users.id))
    .leftJoin(
      accountGroupMemberships,
      and(
        eq(accountGroupMemberships.user_id, organizationMemberships.user_id),
        eq(accountGroupMemberships.scope_type, 'org'),
        eq(accountGroupMemberships.scope_id, organizationMemberships.org_id),
      ),
    )
    .leftJoin(permissionGroups, eq(permissionGroups.id, accountGroupMemberships.group_id))
    .where(eq(organizationMemberships.org_id, orgId))
    .orderBy(users.display_name);

  return result.map((r) => ({ ...r, role: r.role ?? 'member' }));
}

/** Counts members of an org who are also currently active (is_active=true). */
export async function getOrgMemberCounts(orgId: string): Promise<{
  active_owner_count: number;
  member_count: number;
}> {
  // Wave E.F: owner status is the group's legacy_role joined via
  // account_group_memberships, not organization_memberships.role.
  const [row] = await db
    .select({
      active_owner_count: sql<number>`COUNT(*) FILTER (WHERE ${permissionGroups.legacy_role} = 'owner' AND ${users.is_active} = true)::int`,
      member_count: sql<number>`COUNT(*) FILTER (WHERE ${users.is_active} = true)::int`,
    })
    .from(organizationMemberships)
    .innerJoin(users, eq(organizationMemberships.user_id, users.id))
    .leftJoin(
      accountGroupMemberships,
      and(
        eq(accountGroupMemberships.user_id, organizationMemberships.user_id),
        eq(accountGroupMemberships.scope_type, 'org'),
        eq(accountGroupMemberships.scope_id, organizationMemberships.org_id),
      ),
    )
    .leftJoin(permissionGroups, eq(permissionGroups.id, accountGroupMemberships.group_id))
    .where(eq(organizationMemberships.org_id, orgId));

  return {
    active_owner_count: Number(row?.active_owner_count ?? 0),
    member_count: Number(row?.member_count ?? 0),
  };
}

/** Custom error raised when inviteMember detects the invitee is already a
 *  member of the target org. The route handler translates this to 409. */
export class AlreadyMemberError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AlreadyMemberError';
  }
}

/** How long a pending invitation for an existing account stays open. */
export const ORG_INVITATION_TTL_DAYS = 14;

/** Raised when an inviter asks for a role above their own. Routes map it to 403. */
export class InviteRoleNotAllowedError extends Error {
  constructor(message = 'You cannot invite someone with a role above your own') {
    super(message);
    this.name = 'InviteRoleNotAllowedError';
  }
}

/** The lower of two org roles (ROLE_HIERARCHY order). Unknown roles count
 *  as the lowest. */
function lowerRole(a: string, b: string): string {
  const rank = (r: string) => ROLE_HIERARCHY.indexOf(r as (typeof ROLE_HIERARCHY)[number]);
  return rank(a) <= rank(b) ? a : b;
}

/** An invited role may not exceed the inviter's own role in the org
 *  (SuperUsers excepted), and must be a known role below owner. Checked
 *  when the invitation is sent and again when it is accepted. The route
 *  layer applies the same rule before calling the service. */
export function inviteRoleAllowed(role: string, inviterRole: string, inviterIsSuperuser: boolean): boolean {
  if (role === 'owner' || !orgRoleWithin(role, 'admin')) return false;
  return inviterIsSuperuser || orgRoleWithin(role, inviterRole);
}

/** A brand-new account created by an invite (no account existed for the email). */
export interface InvitedNewUser {
  id: string;
  email: string;
  display_name: string;
  avatar_url: string | null;
  role: string;
  is_active: boolean;
  created_at: Date;
  /** True when the account has no password yet and needs an onboarding link. */
  needs_onboarding: boolean;
}

/** A pending invitation recorded for an existing account. */
export interface PendingOrgInvitation {
  id: string;
  org_id: string;
  email: string;
  role: string;
  project_ids: string[];
  expires_at: Date;
}

export type InviteMemberResult =
  | {
      kind: 'created';
      user: InvitedNewUser;
      projects_added: string[];
      projects_skipped: string[];
    }
  | {
      kind: 'pending';
      invitation: PendingOrgInvitation;
      /** For the invitation email only; never sent back to the inviter. */
      invitee: { id: string; email: string; display_name: string };
    };

/**
 * Invite an email address into `orgId`.
 *
 *  - No account for the email yet: the account and its first membership
 *    are created right away (this org becomes its default org).
 *  - The email already has an account: NO membership is written. A pending
 *    invitation is recorded instead (or refreshed, if one exists) and the
 *    invitee accepts it while signed in as themselves (acceptOrgInvitation).
 *    An account must never be attached to an org without its own consent.
 */
export async function inviteMember(
  orgId: string,
  email: string,
  role: string,
  displayName?: string,
  projectIds?: string[],
  opts: {
    invitedBy?: string | null;
    /** The inviter's role in `orgId`; the invited role may not exceed it. */
    inviterRole?: string;
    inviterIsSuperuser?: boolean;
  } = {},
): Promise<InviteMemberResult> {
  if (
    opts.inviterRole !== undefined &&
    !inviteRoleAllowed(role, opts.inviterRole, opts.inviterIsSuperuser ?? false)
  ) {
    throw new InviteRoleNotAllowedError();
  }

  // users.email is UNIQUE, so the email is the global identity of an
  // account; multi-org belonging is expressed via organization_memberships.
  const normalizedEmail = email.toLowerCase().trim();

  // Project assignments (B3 Frndo Launch). Filter out duplicates, validate
  // every project belongs to the org we're inviting into. Cross-org IDs
  // surface a CrossOrgProjectError to the route, which maps to a 400.
  const uniqueProjectIds = projectIds ? Array.from(new Set(projectIds)) : [];
  if (uniqueProjectIds.length > 0) {
    const bad = await findCrossOrgProjects(orgId, uniqueProjectIds);
    if (bad.length > 0) throw new CrossOrgProjectError(bad);
    // A non-admin inviter (a member allowed to invite) may only add the
    // invitee to projects where they are a project admin themselves.
    if (
      opts.inviterRole !== undefined &&
      !opts.inviterIsSuperuser &&
      !isOrgPrivileged(opts.inviterRole)
    ) {
      const notGrantable = opts.invitedBy
        ? await projectsInviterCannotGrant(db, opts.invitedBy, uniqueProjectIds)
        : uniqueProjectIds;
      if (notGrantable.length > 0) throw new ProjectGrantNotAllowedError(notGrantable);
    }
  }
  const [existingUser] = await db
    .select()
    .from(users)
    .where(eq(users.email, normalizedEmail))
    .limit(1);

  if (existingUser) {
    // Already a member of THIS org? Reject — nothing to do.
    const [existingMembership] = await db
      .select({ id: organizationMemberships.id })
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.user_id, existingUser.id),
          eq(organizationMemberships.org_id, orgId),
        ),
      )
      .limit(1);
    if (existingMembership) {
      throw new AlreadyMemberError('User is already a member of this organization');
    }
    // Record (or refresh) a pending invitation. The membership, role and
    // project memberships are only written when the invitee accepts.
    const expiresAt = new Date(Date.now() + ORG_INVITATION_TTL_DAYS * 86_400_000);
    const [invitation] = await db
      .insert(orgMemberInvitations)
      .values({
        org_id: orgId,
        user_id: existingUser.id,
        invited_email: normalizedEmail,
        role,
        project_ids: uniqueProjectIds,
        invited_by: opts.invitedBy ?? null,
        expires_at: expiresAt,
      })
      .onConflictDoUpdate({
        target: [orgMemberInvitations.org_id, orgMemberInvitations.user_id],
        set: {
          invited_email: normalizedEmail,
          role,
          project_ids: uniqueProjectIds,
          invited_by: opts.invitedBy ?? null,
          created_at: new Date(),
          expires_at: expiresAt,
          accepted_at: null,
          declined_at: null,
        },
      })
      .returning({ id: orgMemberInvitations.id });
    return {
      kind: 'pending',
      invitation: {
        id: invitation!.id,
        org_id: orgId,
        email: existingUser.email,
        role,
        project_ids: uniqueProjectIds,
        expires_at: expiresAt,
      },
      invitee: {
        id: existingUser.id,
        email: existingUser.email,
        display_name: existingUser.display_name,
      },
    };
  }

  // Brand-new user — create the user row + their first membership. This
  // org becomes their default. users.org_id is filled in as the legacy
  // single-org fallback; per-org role lives in account_group_memberships.
  //
  // The address starts unconfirmed: the inviter typed it, nobody has shown
  // they receive mail there. Redeeming the onboarding link (mailed to this
  // address) confirms it; an admin setting the password does not.
  return await db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({
        org_id: orgId,
        email: normalizedEmail,
        display_name: displayName ?? normalizedEmail.split('@')[0]!,
        email_verified: false,
      })
      .returning();

    await tx.insert(organizationMemberships).values({
      user_id: user!.id,
      org_id: orgId,
      is_default: true,
    });

    // Wave E.F: role lives in account_group_memberships now.
    await setUserOrgRole(user!.id, orgId, role, {}, tx);

    const projectResult = await insertProjectMemberships(tx, user!.id, uniqueProjectIds);

    const safeUser: InvitedNewUser = {
      id: user!.id,
      email: user!.email,
      display_name: user!.display_name,
      avatar_url: user!.avatar_url,
      role,
      is_active: user!.is_active,
      created_at: user!.created_at,
      needs_onboarding: user!.password_hash == null,
    };
    return {
      kind: 'created' as const,
      user: safeUser,
      projects_added: projectResult.added,
      projects_skipped: projectResult.skipped,
    };
  });
}

/** Raised when an invitation does not exist, is not addressed to the
 *  caller, has expired, or was already answered. Routes map it to 404. */
export class OrgInvitationNotFoundError extends Error {
  constructor(message = 'Invitation not found or no longer open') {
    super(message);
    this.name = 'OrgInvitationNotFoundError';
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Raised when an account whose email address is not confirmed tries to
 *  answer an invitation. Routes map it to 403 EMAIL_NOT_VERIFIED. */
export class InviteeEmailNotVerifiedError extends Error {
  constructor(
    message = 'Confirm your email address before answering an invitation. Use the link we emailed you, or ask for a new one.',
  ) {
    super(message);
    this.name = 'InviteeEmailNotVerifiedError';
  }
}

/**
 * The account's current address and whether its owner has shown they
 * receive mail there. null when the account does not exist.
 */
async function loadAccountAddress(
  userId: string,
  executor: Tx | typeof db = db,
): Promise<{ email: string; email_verified: boolean } | null> {
  const [row] = await executor
    .select({ email: users.email, email_verified: users.email_verified })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) return null;
  return { email: row.email, email_verified: row.email_verified === true };
}

/**
 * Invitations are addressed by email, so only an account that has shown it
 * receives mail at its current address may see or answer them. A
 * self-registered or invite-created account starts unconfirmed
 * (users.email_verified = false) until its owner redeems the confirmation
 * link, the onboarding link, or a password reset link mailed to it.
 */
export async function accountEmailVerified(
  userId: string,
  executor: Tx | typeof db = db,
): Promise<boolean> {
  return (await loadAccountAddress(userId, executor))?.email_verified === true;
}

/**
 * The one rule for who may see or answer an invitation: the account's
 * current address is confirmed AND it is the address the invitation was
 * sent to. An account that has since moved to another mailbox does not
 * carry the invitation along.
 */
function invitationAddressedTo(
  inv: { invited_email: string | null },
  account: { email: string; email_verified: boolean },
): boolean {
  return (
    account.email_verified &&
    !!inv.invited_email &&
    inv.invited_email.toLowerCase() === account.email.toLowerCase().trim()
  );
}

/**
 * Load an open invitation the account may answer, or throw:
 * InviteeEmailNotVerifiedError when the account's address is unconfirmed,
 * OrgInvitationNotFoundError when the invitation is not open or was sent to
 * a different address.
 */
async function loadAnswerableInvitation(tx: Tx, invitationId: string, userId: string) {
  const account = await loadAccountAddress(userId, tx);
  if (!account) throw new OrgInvitationNotFoundError();
  if (!account.email_verified) throw new InviteeEmailNotVerifiedError();
  const inv = await loadOpenInvitationFor(tx, invitationId, userId);
  if (!invitationAddressedTo(inv, account)) throw new OrgInvitationNotFoundError();
  return inv;
}

/**
 * Load an open invitation addressed to `userId` from an org that still
 * exists, or throw. Must run inside a transaction: the row is locked
 * (FOR UPDATE) so two concurrent answers to the same invitation serialize,
 * and the second one sees it already answered.
 */
async function loadOpenInvitationFor(tx: Tx, invitationId: string, userId: string) {
  const [inv] = await tx
    .select()
    .from(orgMemberInvitations)
    .where(
      and(
        eq(orgMemberInvitations.id, invitationId),
        eq(orgMemberInvitations.user_id, userId),
      ),
    )
    .limit(1)
    .for('update');
  if (
    !inv ||
    inv.user_id !== userId ||
    inv.accepted_at ||
    inv.declined_at ||
    new Date(inv.expires_at).getTime() <= Date.now()
  ) {
    throw new OrgInvitationNotFoundError();
  }
  const [org] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, inv.org_id), isNull(organizations.deleted_at)))
    .limit(1);
  if (!org) throw new OrgInvitationNotFoundError();
  return inv;
}

/**
 * The role an accepted invitation grants: the invited role, capped at the
 * inviter's CURRENT role in the org (a SuperUser inviter is not capped).
 * An inviter who has left the org, or is unknown, caps it at 'member'.
 */
async function roleForAcceptedInvitation(
  tx: Tx,
  inv: { org_id: string; role: string; invited_by: string | null },
): Promise<{ role: string; inviterGrantsAnyProject: boolean }> {
  if (!inv.invited_by) return { role: lowerRole(inv.role, 'member'), inviterGrantsAnyProject: true };
  const [inviter] = await tx
    .select({ is_superuser: users.is_superuser })
    .from(users)
    .where(eq(users.id, inv.invited_by))
    .limit(1);
  if (inviter?.is_superuser) return { role: inv.role, inviterGrantsAnyProject: true };
  const [membership] = await tx
    .select({ id: organizationMemberships.id })
    .from(organizationMemberships)
    .where(
      and(
        eq(organizationMemberships.user_id, inv.invited_by),
        eq(organizationMemberships.org_id, inv.org_id),
      ),
    )
    .limit(1);
  // An inviter whose membership has no org-scope group row is a guest
  // (fail closed), as the auth plugins read it; a custom group is 'member'.
  const inviterRole = membership
    ? ((await resolveMembershipRole(inv.invited_by, inv.org_id, tx)) ?? 'guest')
    : 'member';
  return {
    role: lowerRole(inv.role, inviterRole),
    inviterGrantsAnyProject: membership !== undefined && isOrgPrivileged(inviterRole),
  };
}

/** Raised when an inviter lists projects they may not add people to. Routes map it to 403. */
export class ProjectGrantNotAllowedError extends Error {
  constructor(public readonly projectIds: string[]) {
    super('You can only add people to projects where you are a project admin');
    this.name = 'ProjectGrantNotAllowedError';
  }
}

/**
 * The project ids in `projectIds` that `inviterId` may NOT hand out with an
 * invitation. Adding someone to a project is a project admin action, so an
 * inviter who is not an org admin or owner may only list projects where
 * they hold the project admin role (the same rule as
 * POST /projects/:id/members). Org admins, owners and SuperUsers skip this.
 */
async function projectsInviterCannotGrant(
  tx: Tx | typeof db,
  inviterId: string,
  projectIds: string[],
): Promise<string[]> {
  if (projectIds.length === 0) return [];
  const rows = await tx
    .select({ project_id: projectMemberships.project_id, role: projectMemberships.role })
    .from(projectMemberships)
    .where(
      and(
        eq(projectMemberships.user_id, inviterId),
        inArray(projectMemberships.project_id, projectIds),
      ),
    );
  const adminOf = new Set(rows.filter((r) => r.role === 'admin').map((r) => r.project_id));
  return projectIds.filter((id) => !adminOf.has(id));
}

/**
 * The invitee accepts a pending invitation. `userId` must be the signed-in
 * invitee (the route passes request.user.id and refuses API keys and
 * impersonation). Creates the membership with the invited role and adds
 * the invited projects that still belong to the org.
 */
export async function acceptOrgInvitation(opts: {
  invitationId: string;
  userId: string;
}): Promise<{ org_id: string; role: string; projects_added: string[] }> {
  return await db.transaction(async (tx) => {
    const inv = await loadAnswerableInvitation(tx, opts.invitationId, opts.userId);

    const [existing] = await tx
      .select({ id: organizationMemberships.id })
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.user_id, opts.userId),
          eq(organizationMemberships.org_id, inv.org_id),
        ),
      )
      .limit(1);

    let projectsAdded: string[] = [];
    const { role, inviterGrantsAnyProject } = await roleForAcceptedInvitation(tx, inv);
    if (!existing) {
      await tx.insert(organizationMemberships).values({
        user_id: opts.userId,
        org_id: inv.org_id,
        is_default: false,
        invited_by: inv.invited_by ?? null,
      });
      await setUserOrgRole(opts.userId, inv.org_id, role, { grantedBy: inv.invited_by ?? null }, tx);
      const projectIds = inv.project_ids ?? [];
      if (projectIds.length > 0) {
        const stale = new Set(await findCrossOrgProjects(inv.org_id, projectIds));
        // The inviter's rights are checked again here: only projects the
        // inviter may still add people to are joined.
        if (!inviterGrantsAnyProject && inv.invited_by) {
          for (const id of await projectsInviterCannotGrant(tx, inv.invited_by, projectIds)) {
            stale.add(id);
          }
        }
        const valid = projectIds.filter((id) => !stale.has(id));
        projectsAdded = (await insertProjectMemberships(tx, opts.userId, valid)).added;
      }
    }

    await tx
      .update(orgMemberInvitations)
      .set({ accepted_at: new Date() })
      .where(eq(orgMemberInvitations.id, inv.id));

    return { org_id: inv.org_id, role, projects_added: projectsAdded };
  });
}

/** The invitee declines a pending invitation. Writes no membership. */
export async function declineOrgInvitation(opts: {
  invitationId: string;
  userId: string;
}): Promise<{ id: string }> {
  return await db.transaction(async (tx) => {
    const inv = await loadAnswerableInvitation(tx, opts.invitationId, opts.userId);
    await tx
      .update(orgMemberInvitations)
      .set({ declined_at: new Date() })
      .where(eq(orgMemberInvitations.id, inv.id));
    return { id: inv.id };
  });
}

/**
 * Open invitations addressed to `userId`, with the org and inviter names.
 * An account whose email is not confirmed sees none, and a confirmed account
 * sees only those sent to its current address (invitationAddressedTo).
 */
export async function listMyOrgInvitations(userId: string) {
  const account = await loadAccountAddress(userId);
  if (!account?.email_verified) return [];
  const currentAddress = account.email.toLowerCase().trim();
  const rows = await db
    .select({
      id: orgMemberInvitations.id,
      org_id: orgMemberInvitations.org_id,
      org_name: organizations.name,
      org_slug: organizations.slug,
      role: orgMemberInvitations.role,
      invited_by_name: users.display_name,
      created_at: orgMemberInvitations.created_at,
      expires_at: orgMemberInvitations.expires_at,
    })
    .from(orgMemberInvitations)
    .innerJoin(organizations, eq(organizations.id, orgMemberInvitations.org_id))
    .leftJoin(users, eq(users.id, orgMemberInvitations.invited_by))
    .where(
      and(
        eq(orgMemberInvitations.user_id, userId),
        eq(orgMemberInvitations.invited_email, currentAddress),
        isNull(orgMemberInvitations.accepted_at),
        isNull(orgMemberInvitations.declined_at),
        sql`${orgMemberInvitations.expires_at} > now()`,
        isNull(organizations.deleted_at),
      ),
    )
    .orderBy(desc(orgMemberInvitations.created_at));
  return rows;
}

/** Open invitations sent from `orgId` (for the org's admins). */
export async function listPendingOrgInvitations(orgId: string) {
  return await db
    .select({
      id: orgMemberInvitations.id,
      // The address the invitation was sent to (the account may have moved
      // to another address since; then the invitation no longer applies).
      email: orgMemberInvitations.invited_email,
      role: orgMemberInvitations.role,
      invited_by: orgMemberInvitations.invited_by,
      created_at: orgMemberInvitations.created_at,
      expires_at: orgMemberInvitations.expires_at,
    })
    .from(orgMemberInvitations)
    .innerJoin(users, eq(users.id, orgMemberInvitations.user_id))
    .where(
      and(
        eq(orgMemberInvitations.org_id, orgId),
        isNull(orgMemberInvitations.accepted_at),
        isNull(orgMemberInvitations.declined_at),
        sql`${orgMemberInvitations.expires_at} > now()`,
      ),
    )
    .orderBy(desc(orgMemberInvitations.created_at));
}

/** An org admin withdraws an invitation the org sent. Returns false if not found. */
export async function revokeOrgInvitation(orgId: string, invitationId: string): Promise<boolean> {
  const deleted = await db
    .delete(orgMemberInvitations)
    .where(
      and(
        eq(orgMemberInvitations.id, invitationId),
        eq(orgMemberInvitations.org_id, orgId),
        isNull(orgMemberInvitations.accepted_at),
      ),
    )
    .returning({ id: orgMemberInvitations.id });
  return deleted.length > 0;
}

/**
 * Idempotent project-membership insert used by inviteMember. Cross-org
 * validation is performed by the caller (it needs to happen before we
 * start the txn so a bad input doesn't leave a half-created user behind).
 * Returns the per-project added/skipped split so the route can echo it
 * in the invite response.
 */
async function insertProjectMemberships(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  userId: string,
  projectIds: string[],
  defaultRole: 'admin' | 'member' | 'viewer' = 'member',
): Promise<{ added: string[]; skipped: string[] }> {
  if (projectIds.length === 0) return { added: [], skipped: [] };

  const existing = await tx
    .select({ project_id: projectMemberships.project_id })
    .from(projectMemberships)
    .where(
      and(
        eq(projectMemberships.user_id, userId),
        inArray(projectMemberships.project_id, projectIds),
      ),
    );
  const existingSet = new Set(existing.map((r) => r.project_id));

  const toInsert = projectIds.filter((id) => !existingSet.has(id));
  if (toInsert.length > 0) {
    await tx
      .insert(projectMemberships)
      .values(
        toInsert.map((project_id) => ({
          project_id,
          user_id: userId,
          role: defaultRole,
        })),
      )
      .onConflictDoNothing({
        target: [projectMemberships.project_id, projectMemberships.user_id],
      });
  }
  return {
    added: toInsert,
    skipped: projectIds.filter((id) => existingSet.has(id)),
  };
}

/** Raised when the caller's rank isn't strictly above the target's rank. */
export class InsufficientRankError extends Error {
  constructor(message = 'You cannot act on a user at or above your own role') {
    super(message);
    this.name = 'InsufficientRankError';
  }
}

/** Raised when an optimistic-concurrency update found the row, but the
 *  row's version didn't match the caller's `expected_version`. The caller
 *  should re-read the membership and retry (P1-25). `currentVersion` is
 *  surfaced so the API layer can echo it back in the 409 response. */
export class VersionConflictError extends Error {
  public readonly code = 'VERSION_CONFLICT' as const;
  constructor(public readonly currentVersion: number) {
    super('Membership was updated by someone else');
    this.name = 'VersionConflictError';
  }
}

// The rank rule lives in role-rank.ts; re-exported for existing callers.
export { checkRankAbove } from './role-rank.js';

/** True when `userId` holds an organization_memberships row in `orgId`. */
export async function isOrgMember(orgId: string, userId: string): Promise<boolean> {
  const [m] = await db
    .select({ id: organizationMemberships.id })
    .from(organizationMemberships)
    .where(
      and(
        eq(organizationMemberships.user_id, userId),
        eq(organizationMemberships.org_id, orgId),
      ),
    )
    .limit(1);
  return m !== undefined;
}

/** Fetches a user's membership role for a given org, or null if not a member.
 *  Wave E.F: role is resolved from account_group_memberships → permission_groups. */
export async function getMembershipRole(orgId: string, userId: string): Promise<string | null> {
  // Confirm membership first; users without a membership row return null
  // even if a stale group row still exists.
  const [m] = await db
    .select({ id: organizationMemberships.id })
    .from(organizationMemberships)
    .where(
      and(
        eq(organizationMemberships.user_id, userId),
        eq(organizationMemberships.org_id, orgId),
      ),
    )
    .limit(1);
  if (!m) return null;
  return await resolveUserOrgRole(userId, orgId);
}

export type GlobalAccountAuthority =
  | { allowed: true; targetRole: string | null }
  | {
      allowed: false;
      reason:
        | 'self'
        | 'target_not_found'
        | 'is_superuser'
        | 'insufficient_rank'
        | 'not_admin_everywhere';
      message: string;
    };

/**
 * Authority over a member's GLOBAL account.
 *
 * Some member actions taken from one org's admin screens change state that
 * is shared by every org the member belongs to: the password (reset and
 * reset link), the email address, the active flag, force-password-change,
 * the session list (sign out everywhere) and API keys minted for the
 * member. Rank inside the caller's org is not enough for those. This is the
 * one rule every such action uses:
 *
 *  - SuperUsers may act on any account.
 *  - Otherwise the target must be a member of `orgId` that the caller
 *    outranks there (checkRankAbove), and checkAdminDeletionEligibility
 *    (the same rule account deletion uses) must pass: the target is not a
 *    SuperUser, and the caller is admin/owner in EVERY org the target
 *    belongs to and outranks the target in each of them.
 *
 * `targetRole` on success is the target's role in `orgId` (null for a
 * SuperUser caller acting on a non-member).
 */
export async function checkGlobalAccountAuthority(opts: {
  orgId: string;
  targetUserId: string;
  callerUserId: string;
  callerRole: string;
  callerIsSuperuser: boolean;
}): Promise<GlobalAccountAuthority> {
  const { orgId, targetUserId, callerUserId, callerRole, callerIsSuperuser } = opts;

  if (targetUserId === callerUserId) {
    return { allowed: false, reason: 'self', message: 'You cannot do this to your own account here' };
  }

  if (callerIsSuperuser) {
    return { allowed: true, targetRole: await getMembershipRole(orgId, targetUserId) };
  }

  const targetRole = await getMembershipRole(orgId, targetUserId);
  if (!targetRole) {
    // Don't reveal whether the account exists outside the caller's org.
    return { allowed: false, reason: 'target_not_found', message: 'Member not found' };
  }

  const rank = checkRankAbove(callerRole, targetRole, false);
  if (!rank.allowed) {
    return {
      allowed: false,
      reason: 'insufficient_rank',
      message: rank.reason ?? 'You cannot act on a user at or above your own role',
    };
  }

  const eligibility = await checkAdminDeletionEligibility(callerUserId, false, targetUserId);
  if (!eligibility.eligible) {
    switch (eligibility.reason) {
      case 'target_not_found':
        return { allowed: false, reason: 'target_not_found', message: 'Member not found' };
      case 'is_superuser':
        return {
          allowed: false,
          reason: 'is_superuser',
          message: 'Only a SuperUser can change the account of a SuperUser',
        };
      case 'self':
        return { allowed: false, reason: 'self', message: 'You cannot do this to your own account here' };
      case 'insufficient_rank':
        return {
          allowed: false,
          reason: 'insufficient_rank',
          message:
            'This person holds a role at or above yours in another of their organizations, so you cannot change their account. To end their access here, use Remove from organization.',
        };
      default:
        return {
          allowed: false,
          reason: 'not_admin_everywhere',
          message:
            'This person also belongs to an organization you do not administer, so only an admin of every one of their organizations (or a SuperUser) can change their account. To end their access here, use Remove from organization.',
        };
    }
  }

  return { allowed: true, targetRole };
}

/**
 * Throwing form of checkGlobalAccountAuthority for service functions that
 * return null on "not a member" (route: 404) and throw InsufficientRankError
 * on refusal (route: 403).
 */
async function requireGlobalAccountAuthority(opts: {
  orgId: string;
  targetUserId: string;
  callerUserId: string;
  callerRole: string;
  callerIsSuperuser: boolean;
}): Promise<{ ok: true } | { ok: false }> {
  const a = await checkGlobalAccountAuthority(opts);
  // These actions are reached from one org's member screens, so a target who
  // is not a member of that org is "not found" for SuperUsers too.
  if (a.allowed) return a.targetRole === null ? { ok: false } : { ok: true };
  if (a.reason === 'target_not_found') return { ok: false };
  throw new InsufficientRankError(a.message);
}

/** Validates that every project in `projectIds` belongs to `orgId`. Returns
 *  the list of project IDs that do NOT belong (empty = all valid). */
export async function findCrossOrgProjects(orgId: string, projectIds: string[]): Promise<string[]> {
  if (projectIds.length === 0) return [];
  const rows = await db
    .select({ id: projects.id, org_id: projects.org_id })
    .from(projects)
    .where(inArray(projects.id, projectIds));
  const byId = new Map(rows.map((r) => [r.id, r.org_id]));
  const bad: string[] = [];
  for (const pid of projectIds) {
    const row = byId.get(pid);
    if (!row || row !== orgId) bad.push(pid);
  }
  return bad;
}

export async function updateMemberRole(
  orgId: string,
  userId: string,
  role: string,
  opts: { callerRole: string; callerIsSuperuser: boolean; expectedVersion?: number },
): Promise<(PublicUser & { membership_version: number; role: string }) | null> {
  // Wave E.F: role is no longer a column on organization_memberships —
  // it's resolved from account_group_memberships → permission_groups.
  // We still lock the membership row and bump its version so the UI's
  // optimistic-concurrency gate keeps working unchanged.
  const updated = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT 1 FROM organization_memberships WHERE user_id = ${userId} AND org_id = ${orgId} FOR UPDATE`,
    );

    // Load target's current membership version + resolved role for the
    // rank check and for the optimistic-concurrency gate.
    const [existing] = await tx
      .select({ version: organizationMemberships.version })
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.user_id, userId),
          eq(organizationMemberships.org_id, orgId),
        ),
      )
      .limit(1);

    if (!existing) return null;

    const existingRole = (await resolveUserOrgRole(userId, orgId, tx)) ?? 'member';

    const rank = checkRankAbove(opts.callerRole, existingRole, opts.callerIsSuperuser);
    if (!rank.allowed) {
      throw new InsufficientRankError(rank.reason);
    }

    if (
      opts.expectedVersion !== undefined &&
      existing.version !== opts.expectedVersion
    ) {
      throw new VersionConflictError(existing.version);
    }

    // Bump the membership version so any opted-in caller observes the drift.
    const [membership] = await tx
      .update(organizationMemberships)
      .set({ version: sql`${organizationMemberships.version} + 1` })
      .where(
        and(
          eq(organizationMemberships.user_id, userId),
          eq(organizationMemberships.org_id, orgId),
        ),
      )
      .returning({ version: organizationMemberships.version });

    if (!membership) return null;

    // Write the new role into account_group_memberships.
    await setUserOrgRole(userId, orgId, role, {}, tx);

    const [user] = await tx
      .select(publicUserColumns)
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!user) return null;
    return { ...toPublicUser(user), role, membership_version: membership.version };
  });
  // setUserOrgRole cleared the cache inside the transaction; clear it again
  // now that the new role is committed.
  if (updated) await invalidatePermissionsForUser(userId, orgId);
  return updated;
}

/** Raised when the caller tries to reset a password for a user whose role
 *  is above their own, or when they try to reset their own password through
 *  this admin endpoint. */
export class PasswordResetForbiddenError extends Error {
  constructor(
    message: string,
    public readonly code: 'CANNOT_RESET_SELF' | 'INSUFFICIENT_PERMISSIONS' | 'TARGET_NOT_FOUND',
  ) {
    super(message);
    this.name = 'PasswordResetForbiddenError';
  }
}

/**
 * Raise PasswordResetForbiddenError unless the caller has authority over the
 * target's global account (checkGlobalAccountAuthority). Shared by the
 * direct reset and the emailed reset link.
 */
export async function assertCanResetMemberPassword(opts: {
  orgId: string;
  targetUserId: string;
  callerUserId: string;
  callerIsSuperuser: boolean;
  callerRole: string;
}): Promise<void> {
  const a = await checkGlobalAccountAuthority(opts);
  if (a.allowed) return;
  if (a.reason === 'self') {
    throw new PasswordResetForbiddenError(
      'Use profile settings to change your own password',
      'CANNOT_RESET_SELF',
    );
  }
  if (a.reason === 'target_not_found') {
    // Don't leak existence: the target is not a member of the caller's org.
    throw new PasswordResetForbiddenError('Target user not found', 'TARGET_NOT_FOUND');
  }
  throw new PasswordResetForbiddenError(a.message, 'INSUFFICIENT_PERMISSIONS');
}

/**
 * Resets the password of another user. The caller must be either:
 *  - A SuperUser (may reset anyone, anywhere), or
 *  - someone with authority over the target's whole account
 *    (checkGlobalAccountAuthority): the password is global, so outranking
 *    the target in this org alone is not enough.
 *
 * Caller may not reset their own password here — they should go through
 * the profile/settings flow instead.
 *
 * On success, returns the target user (public columns only) + the raw
 * password (visible exactly once to the admin for sharing). All of the
 * target's active sessions are invalidated so any stolen cookie becomes
 * unusable after the reset.
 */
export async function resetMemberPassword(opts: {
  orgId: string;
  targetUserId: string;
  callerUserId: string;
  callerIsSuperuser: boolean;
  callerRole: string;
  newPassword: string | null;
}): Promise<{ user: PublicUser; password: string }> {
  const { orgId, targetUserId, callerUserId, callerIsSuperuser, callerRole, newPassword } = opts;

  if (targetUserId === callerUserId) {
    throw new PasswordResetForbiddenError(
      'Use profile settings to change your own password',
      'CANNOT_RESET_SELF',
    );
  }

  // SuperUsers may reset anyone (regardless of membership in the current
  // org); everyone else needs authority over the whole account.
  const [targetUser] = await db
    .select(publicUserColumns)
    .from(users)
    .where(eq(users.id, targetUserId))
    .limit(1);
  if (!targetUser) {
    throw new PasswordResetForbiddenError('Target user not found', 'TARGET_NOT_FOUND');
  }

  await assertCanResetMemberPassword({
    orgId,
    targetUserId,
    callerUserId,
    callerIsSuperuser,
    callerRole,
  });

  const rawPassword = newPassword ?? (await generatePassword());
  const passwordHash = await argon2.hash(rawPassword);

  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ password_hash: passwordHash, updated_at: new Date() })
      .where(eq(users.id, targetUserId));
    // Invalidate every active session for the target so a leaked cookie
    // can't outlive the reset.
    await tx.delete(sessions).where(eq(sessions.user_id, targetUserId));
  });

  return { user: toPublicUser(targetUser), password: rawPassword };
}

export async function removeMember(
  orgId: string,
  userId: string,
  opts: { callerRole: string; callerIsSuperuser: boolean },
) {
  const targetRole = await getMembershipRole(orgId, userId);
  if (!targetRole) return null;

  const rank = checkRankAbove(opts.callerRole, targetRole, opts.callerIsSuperuser);
  if (!rank.allowed) {
    throw new InsufficientRankError(rank.reason);
  }

  // Remove the membership, the org-scope group row that carries the role,
  // and the sessions acting in this org. The user identity lives globally
  // and may still be a member of other orgs, so the user row stays:
  // deleting it would cascade to their sessions, API keys and every other
  // org's membership.
  const deleted = await db.transaction((tx) => revokeOrgMembership(userId, orgId, tx));

  // After commit, so no request can re-cache the old role in between.
  if (deleted) await invalidatePermissionsForUser(userId, orgId);
  return deleted ?? null;
}

/** Detailed view of a single member in the current org, including the
 *  user's project memberships scoped to THIS org. Returns null if the
 *  target is not a member of this org. */
export async function getOrgMemberDetail(orgId: string, userId: string) {
  // Wave E.F: role resolves via account_group_memberships → permission_groups.
  const [row] = await db
    .select({
      id: users.id,
      email: users.email,
      display_name: users.display_name,
      avatar_url: users.avatar_url,
      timezone: users.timezone,
      is_active: users.is_active,
      disabled_at: users.disabled_at,
      disabled_by: users.disabled_by,
      created_at: users.created_at,
      last_seen_at: users.last_seen_at,
      role: permissionGroups.legacy_role,
      joined_at: organizationMemberships.joined_at,
      is_default_org: organizationMemberships.is_default,
      version: organizationMemberships.version,
    })
    .from(organizationMemberships)
    .innerJoin(users, eq(organizationMemberships.user_id, users.id))
    .leftJoin(
      accountGroupMemberships,
      and(
        eq(accountGroupMemberships.user_id, organizationMemberships.user_id),
        eq(accountGroupMemberships.scope_type, 'org'),
        eq(accountGroupMemberships.scope_id, organizationMemberships.org_id),
      ),
    )
    .leftJoin(permissionGroups, eq(permissionGroups.id, accountGroupMemberships.group_id))
    .where(
      and(
        eq(organizationMemberships.user_id, userId),
        eq(organizationMemberships.org_id, orgId),
      ),
    )
    .limit(1);

  if (!row) return null;

  // Load disabled_by info (only the small identity subset) if set.
  let disabledBy: { id: string; email: string; display_name: string } | null = null;
  if (row.disabled_by) {
    const [dbRow] = await db
      .select({
        id: users.id,
        email: users.email,
        display_name: users.display_name,
      })
      .from(users)
      .where(eq(users.id, row.disabled_by))
      .limit(1);
    disabledBy = dbRow ?? null;
  }

  // Project memberships in THIS org.
  const userProjects = await db
    .select({
      project_id: projects.id,
      name: projects.name,
      role: projectMemberships.role,
      joined_at: projectMemberships.joined_at,
    })
    .from(projectMemberships)
    .innerJoin(projects, eq(projectMemberships.project_id, projects.id))
    .where(
      and(
        eq(projectMemberships.user_id, userId),
        eq(projects.org_id, orgId),
      ),
    )
    .orderBy(projects.name);

  return {
    id: row.id,
    email: row.email,
    display_name: row.display_name,
    avatar_url: row.avatar_url,
    timezone: row.timezone,
    role: row.role ?? 'member',
    is_active: row.is_active,
    disabled_at: row.disabled_at,
    disabled_by: disabledBy,
    joined_at: row.joined_at,
    is_default_org: row.is_default_org,
    version: row.version,
    created_at: row.created_at,
    last_seen_at: row.last_seen_at,
    projects: userProjects,
  };
}

/** Updates display_name / timezone on the target user row. Both live on the
 *  users row and show in every org the member belongs to, so changing them
 *  needs authority over the whole account (checkGlobalAccountAuthority).
 *  Returns the updated user or null if target isn't a member of this org. */
export async function updateMemberProfile(
  orgId: string,
  userId: string,
  data: { display_name?: string; timezone?: string },
  opts: GlobalAccountCaller,
) {
  const check = await requireGlobalAccountAuthority({ orgId, targetUserId: userId, ...opts });
  if (!check.ok) return null;

  const updateValues: Record<string, unknown> = { updated_at: new Date() };
  if (data.display_name !== undefined) updateValues.display_name = data.display_name;
  if (data.timezone !== undefined) updateValues.timezone = data.timezone;

  const [updated] = await db
    .update(users)
    .set(updateValues)
    .where(eq(users.id, userId))
    .returning(publicUserColumns);

  return updated ? toPublicUser(updated) : null;
}

/**
 * Throw SuperuserDisableLockedError when the target is currently disabled
 * and the disable was set by a SuperUser. Only a SuperUser may lift it.
 */
export async function assertNotDisabledBySuperuser(targetUserId: string): Promise<void> {
  const [target] = await db
    .select({ is_active: users.is_active, disabled_by: users.disabled_by })
    .from(users)
    .where(eq(users.id, targetUserId))
    .limit(1);
  if (!target || target.is_active || !target.disabled_by) return;
  const [disabler] = await db
    .select({ is_superuser: users.is_superuser })
    .from(users)
    .where(eq(users.id, target.disabled_by))
    .limit(1);
  // A disabler row that no longer exists is treated as a SuperUser disable:
  // without evidence that an org admin set it, an org admin may not lift it.
  if (!disabler || disabler.is_superuser) {
    throw new SuperuserDisableLockedError();
  }
}

/** Raised when an org admin tries to lift a disable that a SuperUser set. */
export class SuperuserDisableLockedError extends InsufficientRankError {
  constructor() {
    super('This account was disabled by a SuperUser; only a SuperUser can re-enable it');
    this.name = 'SuperuserDisableLockedError';
  }
}

/** Toggle is_active for the target user. users.is_active is GLOBAL (it
 *  signs the member out of every org), so a non-SuperUser caller needs
 *  authority over the whole account (checkGlobalAccountAuthority), and may
 *  never lift a disable that a SuperUser set. When disabling, all of the
 *  target's sessions are invalidated. Returns status + whether the org
 *  now has zero active owners (for a UI banner). */
export async function setMemberActive(
  orgId: string,
  userId: string,
  isActive: boolean,
  opts: {
    callerUserId: string;
    callerRole: string;
    callerIsSuperuser: boolean;
    expectedVersion?: number;
  },
): Promise<{
  user_id: string;
  is_active: boolean;
  disabled_at: Date | null;
  last_owner_remaining: boolean;
  membership_version: number;
} | null> {
  if (userId === opts.callerUserId) {
    throw new InsufficientRankError('You cannot change your own active status');
  }

  const authority = await requireGlobalAccountAuthority({
    orgId,
    targetUserId: userId,
    callerUserId: opts.callerUserId,
    callerRole: opts.callerRole,
    callerIsSuperuser: opts.callerIsSuperuser,
  });
  if (!authority.ok) return null;

  if (isActive && !opts.callerIsSuperuser) {
    await assertNotDisabledBySuperuser(userId);
  }

  const result = await db.transaction(async (tx) => {
    // Optimistic-concurrency gate on the membership row. Even though the
    // active/disabled columns live on `users`, we version by membership so
    // a single UI ("People in THIS org") sees all member-targeted edits
    // through one token.
    const [existing] = await tx
      .select({ version: organizationMemberships.version })
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.user_id, userId),
          eq(organizationMemberships.org_id, orgId),
        ),
      )
      .limit(1);

    if (!existing) return null;

    if (
      opts.expectedVersion !== undefined &&
      existing.version !== opts.expectedVersion
    ) {
      throw new VersionConflictError(existing.version);
    }

    const [bumped] = await tx
      .update(organizationMemberships)
      .set({ version: sql`${organizationMemberships.version} + 1` })
      .where(
        and(
          eq(organizationMemberships.user_id, userId),
          eq(organizationMemberships.org_id, orgId),
        ),
      )
      .returning({ version: organizationMemberships.version });

    const activeColumns = {
      id: users.id,
      is_active: users.is_active,
      disabled_at: users.disabled_at,
    };

    if (isActive) {
      const [u] = await tx
        .update(users)
        .set({ is_active: true, disabled_at: null, disabled_by: null, updated_at: new Date() })
        .where(eq(users.id, userId))
        .returning(activeColumns);
      return u ? { user: u, version: bumped!.version } : null;
    }

    // An account that is already off keeps its disable record, so a
    // SuperUser's disable stays a SuperUser's disable (account-disable.ts).
    const [u] = await tx
      .update(users)
      .set(
        disableAccountValues({
          callerUserId: opts.callerUserId,
          callerIsSuperuser: opts.callerIsSuperuser,
        }),
      )
      .where(eq(users.id, userId))
      .returning(activeColumns);
    // Kill all sessions for the disabled user.
    await tx.delete(sessions).where(eq(sessions.user_id, userId));
    return u ? { user: u, version: bumped!.version } : null;
  });

  if (!result) return null;

  const counts = await getOrgMemberCounts(orgId);

  return {
    user_id: result.user.id,
    is_active: result.user.is_active,
    disabled_at: result.user.disabled_at,
    last_owner_remaining: counts.active_owner_count === 0,
    membership_version: result.version,
  };
}

/** Error raised by transferOwnership for bad preconditions. */
export class TransferOwnershipError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'CALLER_NOT_OWNER'
      | 'TARGET_NOT_MEMBER'
      | 'CANNOT_TRANSFER_TO_SELF',
  ) {
    super(message);
    this.name = 'TransferOwnershipError';
  }
}

/** Atomically transfer ownership from caller to target within an org.
 *  Caller must currently be an owner of the org (or a SuperUser).
 *  Target must be a current member of the org. */
export async function transferOwnership(opts: {
  orgId: string;
  callerUserId: string;
  targetUserId: string;
  callerIsSuperuser: boolean;
}): Promise<{ previous_owner_id: string; new_owner_id: string; org_id: string }> {
  const { orgId, callerUserId, targetUserId, callerIsSuperuser } = opts;

  if (callerUserId === targetUserId) {
    throw new TransferOwnershipError(
      'You cannot transfer ownership to yourself',
      'CANNOT_TRANSFER_TO_SELF',
    );
  }

  const transferred = await db.transaction(async (tx) => {
    // Lock both membership rows to serialize concurrent transfers.
    await tx.execute(
      sql`SELECT 1 FROM organization_memberships WHERE org_id = ${orgId} AND user_id IN (${callerUserId}, ${targetUserId}) FOR UPDATE`,
    );

    // Wave E.F: caller role is resolved from account_group_memberships now.
    const callerRole = await resolveUserOrgRole(callerUserId, orgId, tx);
    const callerHasMembership = callerRole !== null;

    if (!callerIsSuperuser && callerRole !== 'owner') {
      throw new TransferOwnershipError(
        'Only an owner may transfer ownership',
        'CALLER_NOT_OWNER',
      );
    }

    // Confirm target is a member of this org.
    const [targetMembership] = await tx
      .select({ id: organizationMemberships.id })
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.user_id, targetUserId),
          eq(organizationMemberships.org_id, orgId),
        ),
      )
      .limit(1);

    if (!targetMembership) {
      throw new TransferOwnershipError(
        'Target user is not a member of this organization',
        'TARGET_NOT_MEMBER',
      );
    }

    // Demote caller to admin (only if caller had a membership — SuperUsers
    // may not be members of this org). Bump membership `version` (P1-25)
    // so any UI holding a stale copy of either row is forced to re-read.
    if (callerHasMembership) {
      await setUserOrgRole(callerUserId, orgId, 'admin', { grantedBy: callerUserId }, tx);
      await tx
        .update(organizationMemberships)
        .set({ version: sql`${organizationMemberships.version} + 1` })
        .where(
          and(
            eq(organizationMemberships.user_id, callerUserId),
            eq(organizationMemberships.org_id, orgId),
          ),
        );
    }

    // Promote target to owner.
    await setUserOrgRole(targetUserId, orgId, 'owner', { grantedBy: callerUserId }, tx);
    await tx
      .update(organizationMemberships)
      .set({ version: sql`${organizationMemberships.version} + 1` })
      .where(
        and(
          eq(organizationMemberships.user_id, targetUserId),
          eq(organizationMemberships.org_id, orgId),
        ),
      );

    return {
      previous_owner_id: callerUserId,
      new_owner_id: targetUserId,
      org_id: orgId,
    };
  });
  // Both roles are committed now; clear the cached contexts again.
  await invalidatePermissionsForUsers([callerUserId, targetUserId]);
  return transferred;
}

/** Lists a user's project memberships within a single org. Returns null if
 *  the user isn't a member of this org. */
export async function getMemberProjectsInOrg(orgId: string, userId: string) {
  const membershipRole = await getMembershipRole(orgId, userId);
  if (membershipRole === null) return null;

  const rows = await db
    .select({
      project_id: projects.id,
      project_name: projects.name,
      project_slug: projects.slug,
      role: projectMemberships.role,
      joined_at: projectMemberships.joined_at,
      is_archived: projects.is_archived,
    })
    .from(projectMemberships)
    .innerJoin(projects, eq(projectMemberships.project_id, projects.id))
    .where(
      and(
        eq(projectMemberships.user_id, userId),
        eq(projects.org_id, orgId),
      ),
    )
    .orderBy(projects.name);

  return rows;
}

/** Error raised when a project-membership operation finds a project in a
 *  different org than the caller's current org. */
export class CrossOrgProjectError extends Error {
  constructor(public readonly projectIds: string[]) {
    super(`Project(s) not in current org: ${projectIds.join(', ')}`);
    this.name = 'CrossOrgProjectError';
  }
}

/** Bulk-add a user to multiple projects in the caller's current org.
 *  Existing memberships are skipped (no role change). Returns lists of
 *  added vs. skipped project IDs. */
export async function addMemberToProjects(
  orgId: string,
  userId: string,
  assignments: { project_id: string; role: 'admin' | 'member' | 'viewer' }[],
  opts: { callerRole: string; callerIsSuperuser: boolean },
): Promise<{ added: string[]; skipped: string[] }> {
  const targetRole = await getMembershipRole(orgId, userId);
  if (targetRole === null) {
    // Signal "target not a member" via a sentinel — route returns 404.
    throw new InsufficientRankError('Target user is not a member of this organization');
  }

  const rank = checkRankAbove(opts.callerRole, targetRole, opts.callerIsSuperuser);
  if (!rank.allowed) {
    throw new InsufficientRankError(rank.reason);
  }

  const projectIds = assignments.map((a) => a.project_id);
  const bad = await findCrossOrgProjects(orgId, projectIds);
  if (bad.length > 0) throw new CrossOrgProjectError(bad);

  // Find which memberships already exist so we can classify added vs skipped.
  const existing = await db
    .select({ project_id: projectMemberships.project_id })
    .from(projectMemberships)
    .where(
      and(
        eq(projectMemberships.user_id, userId),
        inArray(projectMemberships.project_id, projectIds),
      ),
    );
  const existingSet = new Set(existing.map((r) => r.project_id));

  const toInsert = assignments.filter((a) => !existingSet.has(a.project_id));
  if (toInsert.length > 0) {
    // ON CONFLICT DO NOTHING guards against concurrent inserts racing.
    await db
      .insert(projectMemberships)
      .values(
        toInsert.map((a) => ({
          project_id: a.project_id,
          user_id: userId,
          role: a.role,
        })),
      )
      .onConflictDoNothing({
        target: [projectMemberships.project_id, projectMemberships.user_id],
      });
    if (toInsert.some((a) => a.role === 'admin')) await refreshPermissionContext(userId, orgId);
  }

  return {
    added: toInsert.map((a) => a.project_id),
    skipped: assignments.filter((a) => existingSet.has(a.project_id)).map((a) => a.project_id),
  };
}

/** Update a user's role on a single project in the caller's current org. */
export async function updateMemberProjectRole(
  orgId: string,
  userId: string,
  projectId: string,
  role: 'admin' | 'member' | 'viewer',
  opts: { callerRole: string; callerIsSuperuser: boolean },
): Promise<{ project_id: string; user_id: string; role: string } | null> {
  const targetRole = await getMembershipRole(orgId, userId);
  if (targetRole === null) return null;

  const rank = checkRankAbove(opts.callerRole, targetRole, opts.callerIsSuperuser);
  if (!rank.allowed) {
    throw new InsufficientRankError(rank.reason);
  }

  const bad = await findCrossOrgProjects(orgId, [projectId]);
  if (bad.length > 0) throw new CrossOrgProjectError(bad);

  const [updated] = await db
    .update(projectMemberships)
    .set({ role })
    .where(
      and(
        eq(projectMemberships.user_id, userId),
        eq(projectMemberships.project_id, projectId),
      ),
    )
    .returning({
      project_id: projectMemberships.project_id,
      user_id: projectMemberships.user_id,
      role: projectMemberships.role,
    });

  // Project admin roles feed the user's permission context.
  if (updated) await refreshPermissionContext(userId, orgId);

  return updated ?? null;
}

/** Assert the caller's rank is strictly above the target's membership role
 *  in the given org. Throws InsufficientRankError / returns false-sentinel
 *  if the target isn't a member of the org. */
async function assertRankOverMember(
  orgId: string,
  targetUserId: string,
  opts: { callerRole: string; callerIsSuperuser: boolean },
): Promise<{ ok: true; targetRole: string } | { ok: false }> {
  const targetRole = await getMembershipRole(orgId, targetUserId);
  if (targetRole === null) return { ok: false };
  const rank = checkRankAbove(opts.callerRole, targetRole, opts.callerIsSuperuser);
  if (!rank.allowed) {
    throw new InsufficientRankError(rank.reason);
  }
  return { ok: true, targetRole };
}

/** Caller identity for actions on a member's global account. */
export interface GlobalAccountCaller {
  callerUserId: string;
  callerRole: string;
  callerIsSuperuser: boolean;
}

/** Flip users.force_password_change = true for the target. The flag is
 *  global, so this needs authority over the whole account. */
export async function forcePasswordChange(
  orgId: string,
  targetUserId: string,
  opts: GlobalAccountCaller,
): Promise<{ user_id: string; force_password_change: true } | null> {
  const check = await requireGlobalAccountAuthority({ orgId, targetUserId, ...opts });
  if (!check.ok) return null;

  const [updated] = await db
    .update(users)
    .set({ force_password_change: true, updated_at: new Date() })
    .where(eq(users.id, targetUserId))
    .returning({ id: users.id });

  if (!updated) return null;
  return { user_id: updated.id, force_password_change: true };
}

/**
 * Clear the target's first-time-user flag (`notification_prefs.ftue_completed`)
 * so they re-run the welcome tour on their next sign-in. The rest of the
 * target's notification prefs are preserved (we drop only that one key). An
 * admin may reset themselves (innocuous) or any member they outrank.
 */
// The first-run-tour flag stays on org rank alone: clearing it only shows the
// member the welcome tour again on their next visit and changes no access,
// credential or identity, so it is exempt from checkGlobalAccountAuthority.
export async function resetMemberFtue(
  orgId: string,
  targetUserId: string,
  opts: { callerId: string; callerRole: string; callerIsSuperuser: boolean },
): Promise<{ user_id: string; ftue_completed: false } | null> {
  if (targetUserId !== opts.callerId) {
    const check = await assertRankOverMember(orgId, targetUserId, opts);
    if (!check.ok) return null;
  } else {
    // Self-reset: no rank gate, but the caller must still belong to the org.
    const role = await getMembershipRole(orgId, targetUserId);
    if (role === null) return null;
  }

  const [target] = await db
    .select({ prefs: users.notification_prefs })
    .from(users)
    .where(eq(users.id, targetUserId));
  if (!target) return null;

  const prefs = { ...((target.prefs as Record<string, unknown> | null) ?? {}) };
  delete prefs.ftue_completed;

  const [updated] = await db
    .update(users)
    .set({ notification_prefs: prefs, updated_at: new Date() })
    .where(eq(users.id, targetUserId))
    .returning({ id: users.id });

  if (!updated) return null;
  return { user_id: updated.id, ftue_completed: false };
}

/** Delete every session owned by the target user. Sessions are global
 *  (they span every org), so this needs authority over the whole account. */
export async function signOutMemberEverywhere(
  orgId: string,
  targetUserId: string,
  opts: GlobalAccountCaller,
): Promise<{ revoked: number } | null> {
  const check = await requireGlobalAccountAuthority({ orgId, targetUserId, ...opts });
  if (!check.ok) return null;

  const deleted = await db
    .delete(sessions)
    .where(eq(sessions.user_id, targetUserId))
    .returning({ id: sessions.id });

  return { revoked: deleted.length };
}

/** List api_keys metadata for the target user, scoped to the current org. */
export async function listMemberApiKeys(
  orgId: string,
  targetUserId: string,
  opts: { callerRole: string; callerIsSuperuser: boolean },
): Promise<
  | {
      id: string;
      name: string;
      key_prefix: string;
      scope: string;
      project_ids: string[] | null;
      expires_at: Date | null;
      created_at: Date;
      last_used_at: Date | null;
    }[]
  | null
> {
  const check = await assertRankOverMember(orgId, targetUserId, opts);
  if (!check.ok) return null;

  const rows = await db
    .select({
      id: apiKeys.id,
      name: apiKeys.name,
      key_prefix: apiKeys.key_prefix,
      scope: apiKeys.scope,
      project_ids: apiKeys.project_ids,
      expires_at: apiKeys.expires_at,
      created_at: apiKeys.created_at,
      last_used_at: apiKeys.last_used_at,
    })
    .from(apiKeys)
    // Bolt run credentials are short-lived system keys minted per automation
    // run; they are not part of the member's own keys.
    .where(
      and(
        eq(apiKeys.user_id, targetUserId),
        eq(apiKeys.org_id, orgId),
        ne(apiKeys.name, RUN_CREDENTIAL_KEY_NAME),
      ),
    )
    .orderBy(apiKeys.created_at);

  return rows;
}

/** Create an API key on behalf of the target user, scoped to the current
 *  org. A key authenticates AS the target (and a SuperUser's key is not
 *  bound to one org), so minting one needs authority over the whole
 *  account (checkGlobalAccountAuthority). */
export async function createMemberApiKey(
  orgId: string,
  targetUserId: string,
  data: {
    name: string;
    scope: 'read' | 'read_write' | 'admin';
    project_ids?: string[];
    expires_days?: number;
  },
  opts: GlobalAccountCaller,
): Promise<{
  id: string;
  name: string;
  scope: string;
  key_prefix: string;
  project_ids: string[] | null;
  expires_at: Date | null;
  created_at: Date;
  token: string;
} | null> {
  const check = await requireGlobalAccountAuthority({ orgId, targetUserId, ...opts });
  if (!check.ok) return null;

  if (data.project_ids && data.project_ids.length > 0) {
    const bad = await findCrossOrgProjects(orgId, data.project_ids);
    if (bad.length > 0) throw new CrossOrgProjectError(bad);
  }

  const rawToken = `bbam_${randomBytes(32).toString('base64url')}`;
  const { key_prefix: keyPrefix, key_lookup: keyLookup } = await apiKeyStorageFields(rawToken);
  const keyHash = await argon2.hash(rawToken);

  const expiresAt =
    data.expires_days && data.expires_days > 0
      ? new Date(Date.now() + data.expires_days * 86_400_000)
      : null;

  const [row] = await db
    .insert(apiKeys)
    .values({
      user_id: targetUserId,
      org_id: orgId,
      name: data.name,
      key_hash: keyHash,
      key_prefix: keyPrefix,
      key_lookup: keyLookup,
      scope: data.scope,
      project_ids: data.project_ids ?? null,
      expires_at: expiresAt,
      // The caller holds this token, so it acts as the target in this org
      // only and never with SuperUser powers (apiKeyHolder).
      minted_by: opts.callerUserId,
    })
    .returning();

  return {
    id: row!.id,
    name: row!.name,
    scope: row!.scope,
    key_prefix: row!.key_prefix,
    project_ids: row!.project_ids,
    expires_at: row!.expires_at,
    created_at: row!.created_at,
    token: rawToken,
  };
}

/** Hard-delete an api_keys row. Returns false if not found / doesn't belong
 *  to the target user + current org (anti-enumeration). */
export async function deleteMemberApiKey(
  orgId: string,
  targetUserId: string,
  keyId: string,
  opts: { callerRole: string; callerIsSuperuser: boolean },
): Promise<boolean | null> {
  const check = await assertRankOverMember(orgId, targetUserId, opts);
  if (!check.ok) return null;

  const [deleted] = await db
    .delete(apiKeys)
    .where(
      and(
        eq(apiKeys.id, keyId),
        eq(apiKeys.user_id, targetUserId),
        eq(apiKeys.org_id, orgId),
      ),
    )
    .returning({ id: apiKeys.id });

  return deleted ? true : false;
}

/** Returns activity_log rows where actor_id = targetUserId, scoped to
 *  projects within the current org. Cursor is base64url of
 *  `${created_at_iso}|${id}` (DESC). */
export async function listMemberActivity(
  orgId: string,
  targetUserId: string,
  q: { limit: number; cursor: string | null },
  opts: { callerRole: string; callerIsSuperuser: boolean },
): Promise<{
  data: {
    id: string;
    project_id: string;
    project_name: string;
    task_id: string | null;
    action: string;
    details: unknown;
    created_at: Date;
    impersonator_id: string | null;
  }[];
  next_cursor: string | null;
} | null> {
  const check = await assertRankOverMember(orgId, targetUserId, opts);
  if (!check.ok) return null;

  const limit = Math.min(Math.max(q.limit, 1), 200);

  // Decode cursor.
  let cursorCreatedAt: Date | null = null;
  let cursorId: string | null = null;
  if (q.cursor) {
    try {
      const decoded = Buffer.from(q.cursor, 'base64url').toString('utf8');
      const [ts, id] = decoded.split('|');
      if (ts && id) {
        const d = new Date(ts);
        if (!Number.isNaN(d.getTime())) {
          cursorCreatedAt = d;
          cursorId = id;
        }
      }
    } catch {
      // ignore malformed cursor and start from the beginning
    }
  }

  const conditions = [
    eq(activityLog.actor_id, targetUserId),
    eq(projects.org_id, orgId),
  ];
  if (cursorCreatedAt && cursorId) {
    // Strict DESC compound: (created_at, id) < (cursor_created_at, cursor_id)
    conditions.push(
      or(
        lt(activityLog.created_at, cursorCreatedAt),
        and(
          eq(activityLog.created_at, cursorCreatedAt),
          lt(activityLog.id, cursorId),
        ),
      )!,
    );
  }

  const rows = await db
    .select({
      id: activityLog.id,
      project_id: activityLog.project_id,
      project_name: projects.name,
      task_id: activityLog.task_id,
      action: activityLog.action,
      details: activityLog.details,
      created_at: activityLog.created_at,
      impersonator_id: activityLog.impersonator_id,
    })
    .from(activityLog)
    .innerJoin(projects, eq(activityLog.project_id, projects.id))
    .where(and(...conditions))
    .orderBy(desc(activityLog.created_at), desc(activityLog.id))
    .limit(limit + 1);

  let nextCursor: string | null = null;
  const data = rows.slice(0, limit);
  if (rows.length > limit) {
    const last = data[data.length - 1]!;
    nextCursor = Buffer.from(
      `${last.created_at.toISOString()}|${last.id}`,
      'utf8',
    ).toString('base64url');
  }

  return { data, next_cursor: nextCursor };
}

/** Raised when the caller's current_password doesn't verify. */
export class InvalidCurrentPasswordError extends Error {
  constructor() {
    super('Current password is incorrect');
    this.name = 'InvalidCurrentPasswordError';
  }
}

/** User changes their own password. Verifies current_password, hashes the
 *  new one, clears force_password_change, and invalidates all OTHER
 *  sessions for the user (keeping `currentSessionId` alive). */
export async function changeOwnPassword(opts: {
  userId: string;
  currentPassword: string;
  newPassword: string;
  currentSessionId: string | null;
}): Promise<void> {
  const { userId, currentPassword, newPassword, currentSessionId } = opts;

  const [user] = await db
    .select({ id: users.id, password_hash: users.password_hash })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!user || !user.password_hash) {
    throw new InvalidCurrentPasswordError();
  }

  const valid = await argon2.verify(user.password_hash, currentPassword);
  if (!valid) {
    throw new InvalidCurrentPasswordError();
  }

  const newHash = await argon2.hash(newPassword);

  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({
        password_hash: newHash,
        force_password_change: false,
        updated_at: new Date(),
      })
      .where(eq(users.id, userId));

    // Invalidate all OTHER sessions for this user.
    if (currentSessionId) {
      await tx.execute(
        sql`DELETE FROM sessions WHERE user_id = ${userId} AND id <> ${currentSessionId}`,
      );
    } else {
      await tx.delete(sessions).where(eq(sessions.user_id, userId));
    }
  });
}

/** Remove a user from a single project in the caller's current org. */
export async function removeMemberFromProject(
  orgId: string,
  userId: string,
  projectId: string,
  opts: { callerRole: string; callerIsSuperuser: boolean },
): Promise<boolean | null> {
  const targetRole = await getMembershipRole(orgId, userId);
  if (targetRole === null) return null;

  const rank = checkRankAbove(opts.callerRole, targetRole, opts.callerIsSuperuser);
  if (!rank.allowed) {
    throw new InsufficientRankError(rank.reason);
  }

  const bad = await findCrossOrgProjects(orgId, [projectId]);
  if (bad.length > 0) throw new CrossOrgProjectError(bad);

  const [deleted] = await db
    .delete(projectMemberships)
    .where(
      and(
        eq(projectMemberships.user_id, userId),
        eq(projectMemberships.project_id, projectId),
      ),
    )
    .returning({ project_id: projectMemberships.project_id });

  if (deleted) await refreshPermissionContext(userId, orgId);

  return deleted ? true : false;
}
