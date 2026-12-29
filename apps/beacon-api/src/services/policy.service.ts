import { eq, and } from 'drizzle-orm';
import { db } from '../db/index.js';
import { beaconExpiryPolicies, projectMemberships, projects } from '../db/schema/index.js';
import { BeaconError } from './beacon.service.js';

// ---------------------------------------------------------------------------
// Org scoping
// ---------------------------------------------------------------------------

/**
 * A Project-scope policy is always read and written inside one org: the
 * project must belong to that org, and the policy row carries the same
 * organization_id. Throws 404 (the same answer as a missing project)
 * otherwise.
 */
export async function assertProjectInOrg(projectId: string, orgId: string): Promise<void> {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.org_id, orgId)))
    .limit(1);
  if (!project) throw new BeaconError('NOT_FOUND', 'Project not found', 404);
}

/** True when the user holds the admin role on the given project. */
export async function isProjectAdmin(projectId: string, userId: string): Promise<boolean> {
  const [row] = await db
    .select({ role: projectMemberships.role })
    .from(projectMemberships)
    .where(and(eq(projectMemberships.project_id, projectId), eq(projectMemberships.user_id, userId)))
    .limit(1);
  return row?.role === 'admin';
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EffectivePolicy {
  min_days: number;
  max_days: number;
  default_days: number;
  grace_days: number;
}

export type PolicyScope = 'System' | 'Organization' | 'Project';

export interface PolicyInput {
  min_expiry_days: number;
  max_expiry_days: number;
  default_expiry_days: number;
  grace_period_days: number;
}

export interface PolicyValidationWarning {
  level: 'warn';
  message: string;
}

// Hard-coded fallback when no System policy exists
const FALLBACK_POLICY: EffectivePolicy = {
  min_days: 7,
  max_days: 365,
  default_days: 90,
  grace_days: 14,
};

// ---------------------------------------------------------------------------
// resolveExpiryPolicy — §3.2
// ---------------------------------------------------------------------------

/**
 * Walk the hierarchy System → Org → Project, narrowing the effective range
 * at each level.  Returns the fully resolved policy.
 */
export async function resolveExpiryPolicy(
  projectId: string | null,
  orgId: string,
): Promise<EffectivePolicy> {
  // --- System ---
  const [sysRow] = await db
    .select()
    .from(beaconExpiryPolicies)
    .where(eq(beaconExpiryPolicies.scope, 'System'))
    .limit(1);

  const effective: EffectivePolicy = sysRow
    ? {
        min_days: sysRow.min_expiry_days,
        max_days: sysRow.max_expiry_days,
        default_days: sysRow.default_expiry_days,
        grace_days: sysRow.grace_period_days,
      }
    : { ...FALLBACK_POLICY };

  // --- Organization ---
  const [orgRow] = await db
    .select()
    .from(beaconExpiryPolicies)
    .where(
      and(
        eq(beaconExpiryPolicies.scope, 'Organization'),
        eq(beaconExpiryPolicies.organization_id, orgId),
      ),
    )
    .limit(1);

  if (orgRow) {
    effective.min_days = Math.max(effective.min_days, orgRow.min_expiry_days);
    effective.max_days = Math.min(effective.max_days, orgRow.max_expiry_days);
    effective.default_days = clamp(
      orgRow.default_expiry_days,
      effective.min_days,
      effective.max_days,
    );
    effective.grace_days = orgRow.grace_period_days;
  }

  // --- Project ---
  if (projectId) {
    const [projRow] = await db
      .select()
      .from(beaconExpiryPolicies)
      .where(
        and(
          eq(beaconExpiryPolicies.scope, 'Project'),
          eq(beaconExpiryPolicies.project_id, projectId),
          eq(beaconExpiryPolicies.organization_id, orgId),
        ),
      )
      .limit(1);

    if (projRow) {
      effective.min_days = Math.max(effective.min_days, projRow.min_expiry_days);
      effective.max_days = Math.min(effective.max_days, projRow.max_expiry_days);
      effective.default_days = clamp(
        projRow.default_expiry_days,
        effective.min_days,
        effective.max_days,
      );
      effective.grace_days = projRow.grace_period_days;
    }
  }

  // Sanity check
  if (effective.min_days > effective.max_days) {
    throw new BeaconError(
      'POLICY_CONFLICT',
      `Policy conflict: child min (${effective.min_days}) exceeds parent max (${effective.max_days})`,
      409,
    );
  }

  return effective;
}

// ---------------------------------------------------------------------------
// validatePolicySave — §3.3
// ---------------------------------------------------------------------------

/**
 * Validate that a new policy at the given scope respects its parent bounds.
 * Returns warnings about child policies that may need clamping.
 */
export async function validatePolicySave(
  newPolicy: PolicyInput,
  scope: PolicyScope,
  orgId?: string,
  _projectId?: string,
): Promise<PolicyValidationWarning[]> {
  const warnings: PolicyValidationWarning[] = [];

  // Internal consistency
  if (newPolicy.min_expiry_days > newPolicy.default_expiry_days) {
    throw new BeaconError(
      'VALIDATION_ERROR',
      'min_expiry_days must be <= default_expiry_days',
      400,
    );
  }
  if (newPolicy.default_expiry_days > newPolicy.max_expiry_days) {
    throw new BeaconError(
      'VALIDATION_ERROR',
      'default_expiry_days must be <= max_expiry_days',
      400,
    );
  }
  if (newPolicy.min_expiry_days < 1) {
    throw new BeaconError(
      'VALIDATION_ERROR',
      'min_expiry_days must be > 0',
      400,
    );
  }

  // Load parent policy to validate against
  let parent: EffectivePolicy | null = null;

  if (scope === 'Organization') {
    // Parent is System
    const [sysRow] = await db
      .select()
      .from(beaconExpiryPolicies)
      .where(eq(beaconExpiryPolicies.scope, 'System'))
      .limit(1);
    if (sysRow) {
      parent = {
        min_days: sysRow.min_expiry_days,
        max_days: sysRow.max_expiry_days,
        default_days: sysRow.default_expiry_days,
        grace_days: sysRow.grace_period_days,
      };
    }
  } else if (scope === 'Project' && orgId) {
    // Parent is Org (or System if no org policy)
    parent = await resolveExpiryPolicy(null, orgId);
  }

  if (parent) {
    if (newPolicy.min_expiry_days < parent.min_days) {
      throw new BeaconError(
        'VALIDATION_ERROR',
        `Minimum (${newPolicy.min_expiry_days}) is below parent minimum (${parent.min_days})`,
        400,
      );
    }
    if (newPolicy.max_expiry_days > parent.max_days) {
      throw new BeaconError(
        'VALIDATION_ERROR',
        `Maximum (${newPolicy.max_expiry_days}) exceeds parent maximum (${parent.max_days})`,
        400,
      );
    }
  }

  // Check child policies for clamping warnings
  if (scope === 'System') {
    const children = await db
      .select()
      .from(beaconExpiryPolicies)
      .where(eq(beaconExpiryPolicies.scope, 'Organization'));
    for (const child of children) {
      if (
        child.min_expiry_days < newPolicy.min_expiry_days ||
        child.max_expiry_days > newPolicy.max_expiry_days
      ) {
        warnings.push({
          level: 'warn',
          message: `Org policy (org ${child.organization_id}) is out of range and will be auto-clamped`,
        });
      }
    }
  } else if (scope === 'Organization' && orgId) {
    // Only this org's project policies are its children.
    const children = await db
      .select()
      .from(beaconExpiryPolicies)
      .where(
        and(
          eq(beaconExpiryPolicies.scope, 'Project'),
          eq(beaconExpiryPolicies.organization_id, orgId),
        ),
      );
    for (const child of children) {
      if (
        child.min_expiry_days < newPolicy.min_expiry_days ||
        child.max_expiry_days > newPolicy.max_expiry_days
      ) {
        warnings.push({
          level: 'warn',
          message: `Project policy (project ${child.project_id}) is out of range and will be auto-clamped`,
        });
      }
    }
  }

  return warnings;
}

// ---------------------------------------------------------------------------
// getPolicy
// ---------------------------------------------------------------------------

export async function getPolicy(
  scope: PolicyScope,
  orgId?: string,
  projectId?: string,
) {
  const conditions = [eq(beaconExpiryPolicies.scope, scope)];

  if (scope === 'Organization' || scope === 'Project') {
    // Org and Project rows are only ever looked up inside one org; without
    // an org (or, for Project, a project) there is no row to return.
    if (!orgId) return null;
    conditions.push(eq(beaconExpiryPolicies.organization_id, orgId));
  }
  if (scope === 'Project') {
    if (!projectId) return null;
    conditions.push(eq(beaconExpiryPolicies.project_id, projectId));
  }

  const [row] = await db
    .select()
    .from(beaconExpiryPolicies)
    .where(and(...conditions))
    .limit(1);

  return row ?? null;
}

// ---------------------------------------------------------------------------
// setPolicy
// ---------------------------------------------------------------------------

export async function setPolicy(
  scope: PolicyScope,
  orgId: string | undefined,
  projectId: string | undefined,
  data: PolicyInput,
  userId: string,
) {
  if (scope === 'Organization' && !orgId) {
    throw new BeaconError('VALIDATION_ERROR', 'Organization policies need an organization', 400);
  }
  if (scope === 'Project') {
    if (!orgId || !projectId) {
      throw new BeaconError('VALIDATION_ERROR', 'project_id is required for Project policies', 400);
    }
    await assertProjectInOrg(projectId, orgId);
  }

  const warnings = await validatePolicySave(data, scope, orgId, projectId);

  const existing = await getPolicy(scope, orgId, projectId);

  let row;
  if (existing) {
    [row] = await db
      .update(beaconExpiryPolicies)
      .set({
        min_expiry_days: data.min_expiry_days,
        max_expiry_days: data.max_expiry_days,
        default_expiry_days: data.default_expiry_days,
        grace_period_days: data.grace_period_days,
        set_by: userId,
        updated_at: new Date(),
      })
      .where(eq(beaconExpiryPolicies.id, existing.id))
      .returning();
  } else {
    [row] = await db
      .insert(beaconExpiryPolicies)
      .values({
        scope,
        // System rows belong to no org or project; Organization rows to no
        // project. This matches how the resolvers and the sweep read them.
        organization_id: scope === 'System' ? null : (orgId ?? null),
        project_id: scope === 'Project' ? (projectId ?? null) : null,
        min_expiry_days: data.min_expiry_days,
        max_expiry_days: data.max_expiry_days,
        default_expiry_days: data.default_expiry_days,
        grace_period_days: data.grace_period_days,
        set_by: userId,
      })
      .returning();
  }

  return { policy: row!, warnings };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
