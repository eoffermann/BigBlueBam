// ---------------------------------------------------------------------------
// Project membership for service accounts
//
// Service accounts follow the same project access rule as people
// (middleware/authorize.ts resolveProjectRole): a project route acts for a
// service account only in projects where it holds a project_memberships
// row. There is deliberately no org-wide exception for kind='service':
// org members can mint their own service accounts (POST
// /auth/service-accounts), so such an exception would reach every project
// in the org.
//
// A service account therefore needs a membership in each project it works
// in. Operators add it with
//   cli add-service-account-to-projects --email <svc email> --all-projects
// or a project admin adds it on the project's Members page. Bolt automation
// actions do not use a service account: they act as the person who last
// wrote the automation, with that person's own project memberships.
// ---------------------------------------------------------------------------

import { eq, and, inArray } from 'drizzle-orm';
import { users } from '../db/schema/users.js';
import { projects } from '../db/schema/projects.js';
import { projectMemberships } from '../db/schema/project-memberships.js';
import { organizationMemberships } from '../db/schema/organization-memberships.js';

export class ServiceAccountProjectsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServiceAccountProjectsError';
  }
}

export interface AddServiceAccountToProjectsInput {
  /** The service account's user id. */
  userId: string;
  /** Project ids to join. Omit to join every project in the account's org. */
  projectIds?: string[];
}

export interface AddServiceAccountToProjectsResult {
  orgId: string;
  /** Projects the account was added to by this call. */
  added: string[];
  /** Projects the account already belonged to. */
  alreadyMember: string[];
  /** Requested project ids that are not in the account's org (not joined). */
  outsideOrg: string[];
}

// Loose structural type so both the app's db and the CLI's own drizzle
// connection can be passed in.
// biome-ignore lint/suspicious/noExplicitAny: drizzle instances differ by driver
type Db = any;

export async function addServiceAccountToProjects(
  db: Db,
  input: AddServiceAccountToProjectsInput,
): Promise<AddServiceAccountToProjectsResult> {
  const userRows = (await db
    .select({ id: users.id, org_id: users.org_id, kind: users.kind })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1)) as Array<{ id: string; org_id: string; kind: string }>;
  const user = userRows.find((u) => u.id === input.userId);
  if (!user) throw new ServiceAccountProjectsError('Service account not found');
  if (user.kind !== 'service') {
    throw new ServiceAccountProjectsError(
      'This command only adds service accounts; add people on the project Members page',
    );
  }
  // users.org_id is the org that created the service account (its owner
  // org). It still has to hold a membership there: once removed from that
  // org it gets no new project access. Queried inline with the caller's db
  // so the CLI's own connection works too.
  const membershipRows = (await db
    .select({ org_id: organizationMemberships.org_id })
    .from(organizationMemberships)
    .where(
      and(
        eq(organizationMemberships.user_id, user.id),
        eq(organizationMemberships.org_id, user.org_id),
      ),
    )
    .limit(1)) as Array<{ org_id: string }>;
  if (!membershipRows.some((m) => m.org_id === user.org_id)) {
    throw new ServiceAccountProjectsError(
      'Service account is no longer a member of its organization',
    );
  }

  const requested = input.projectIds ? [...new Set(input.projectIds)] : null;
  const projectRows = (await db
    .select({ id: projects.id, org_id: projects.org_id })
    .from(projects)
    .where(
      requested
        ? and(eq(projects.org_id, user.org_id), inArray(projects.id, requested))
        : eq(projects.org_id, user.org_id),
    )) as Array<{ id: string; org_id: string }>;
  const inOrg = projectRows
    .filter((p) => p.org_id === user.org_id && (!requested || requested.includes(p.id)))
    .map((p) => p.id);
  const outsideOrg = requested ? requested.filter((id) => !inOrg.includes(id)) : [];

  if (inOrg.length === 0) {
    return { orgId: user.org_id, added: [], alreadyMember: [], outsideOrg };
  }

  const existingRows = (await db
    .select({ project_id: projectMemberships.project_id, user_id: projectMemberships.user_id })
    .from(projectMemberships)
    .where(
      and(eq(projectMemberships.user_id, user.id), inArray(projectMemberships.project_id, inOrg)),
    )) as Array<{ project_id: string; user_id: string }>;
  const existing = new Set(
    existingRows.filter((r) => r.user_id === user.id).map((r) => r.project_id),
  );
  const toAdd = inOrg.filter((id) => !existing.has(id));

  if (toAdd.length > 0) {
    await db
      .insert(projectMemberships)
      .values(toAdd.map((project_id) => ({ project_id, user_id: user.id, role: 'member' })))
      .onConflictDoNothing();
  }

  return {
    orgId: user.org_id,
    added: toAdd,
    alreadyMember: inOrg.filter((id) => existing.has(id)),
    outsideOrg,
  };
}
