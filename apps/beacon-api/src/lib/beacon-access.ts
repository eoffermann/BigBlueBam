// ---------------------------------------------------------------------------
// Beacon read / edit rules for single-beacon access.
//
// Shared by the HTTP guards (middleware/authorize.ts), the collaboration
// socket (ws/auth.ts), getBeacon (services/beacon.service.ts) and
// upsert-by-slug (services/entry-upsert.service.ts), so those agree on who
// may see and who may change one beacon.
//
// The read rule is NOT yet the only copy. These list / search filters encode
// it on their own and must change together with this file:
//   - services/beacon.service.ts: listBeacons (SQL WHERE clause).
//   - services/search.service.ts: hybridSearch and suggestBeacons (in-memory
//     filters after the query).
//   - services/graph.service.ts: the visFilter SQL fragments. They only
//     admit 'Organization' (not 'Public'), so they are stricter than the
//     rule below for Public beacons.
//   - apps/api/src/services/visibility.service.ts: preflightBeaconEntry
//     (the can_access preflight).
//   - apps/bench-api/src/services/query.service.ts: scopeClauses, the 'beacon'
//     row rule that limits Bench queries on beacon_entries (SQL WHERE clause).
// None of them turns a slug into a row.
//
// Read:
//   - SuperUser: always.
//   - Otherwise the beacon must be in the caller's org, and:
//       Public / Organization: any org member. Public means visible to the
//         whole org (docs/apps/beacon/help.md), the same as Organization; it
//         never means visible outside the org or without a session.
//       Private: owner or creator only.
//       Project: owner, creator, or a member of the beacon's project. A
//         Project beacon with no project has no members, so only its owner
//         and creator read it (as listBeacons, the graph filters and the
//         can_access preflight already decide).
//   Whether a role reads Beacon at all is the route's requireCan read id
//   (beacon.beacon.get, beacon.beacon.list, ...), which the built-in Guest
//   group does not hold. These rules only pick which beacons a reader sees.
// Edit:
//   - SuperUser: always.
//   - Otherwise the beacon must be in the caller's org, a project-scoped
//     beacon needs the caller to be its owner, creator or a project member
//     (the "project gate"), and then org admins / owners may edit any beacon
//     while other roles may edit only beacons they own or created.
//
// Slugs are unique per organization (migration 0409), so any lookup that turns
// a slug into a row must also filter on the caller's org: see slugInOrg().
// A consequence: a slug link (/beacon/<slug>) resolves in the org that is
// active when it is opened, and a SuperUser reads by slug only inside the
// active org. UUID links do not depend on the active org, so links that leave
// the app (Bolt payload beacon.url, notification deep links) use the UUID.
// ---------------------------------------------------------------------------

import { and, eq, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { beaconEntries, projectMemberships } from '../db/schema/index.js';

const ROLE_HIERARCHY = ['viewer', 'member', 'admin', 'owner'] as const;

export function roleLevel(role: string): number {
  const idx = ROLE_HIERARCHY.indexOf(role as (typeof ROLE_HIERARCHY)[number]);
  return idx >= 0 ? idx : -1;
}

export interface BeaconAccessSubject {
  organization_id: string;
  project_id: string | null;
  visibility: string;
  owned_by: string;
  created_by: string;
}

export interface BeaconAccessActor {
  userId: string;
  orgId: string;
  role: string;
  isSuperuser: boolean;
}

export interface BeaconAccess {
  /** The beacon belongs to the caller's org (always true for a SuperUser). */
  inOrg: boolean;
  canRead: boolean;
  /** Project-scoped beacons: the caller is owner, creator or a project member. */
  passesProjectGate: boolean;
  canEdit: boolean;
}

/** Pure evaluation of the rules above, given the caller's project membership. */
export function evaluateBeaconAccess(
  beacon: BeaconAccessSubject,
  actor: BeaconAccessActor,
  isProjectMember: boolean,
): BeaconAccess {
  if (actor.isSuperuser) {
    return { inOrg: true, canRead: true, passesProjectGate: true, canEdit: true };
  }

  const inOrg = beacon.organization_id === actor.orgId;
  if (!inOrg) {
    return { inOrg: false, canRead: false, passesProjectGate: false, canEdit: false };
  }

  const isOwnerOrCreator =
    beacon.owned_by === actor.userId || beacon.created_by === actor.userId;

  let canRead: boolean;
  switch (beacon.visibility) {
    case 'Public':
    case 'Organization':
      canRead = true;
      break;
    case 'Private':
      canRead = isOwnerOrCreator;
      break;
    case 'Project':
      canRead = isOwnerOrCreator || (Boolean(beacon.project_id) && isProjectMember);
      break;
    default:
      canRead = false;
  }

  const passesProjectGate = !beacon.project_id || isOwnerOrCreator || isProjectMember;
  const canEdit =
    passesProjectGate && (roleLevel(actor.role) >= roleLevel('admin') || isOwnerOrCreator);

  return { inOrg, canRead, passesProjectGate, canEdit };
}

export async function isProjectMember(projectId: string, userId: string): Promise<boolean> {
  const [membership] = await db
    .select({ id: projectMemberships.id })
    .from(projectMemberships)
    .where(
      and(
        eq(projectMemberships.project_id, projectId),
        eq(projectMemberships.user_id, userId),
      ),
    )
    .limit(1);
  return Boolean(membership);
}

/** Evaluate the rules, loading project membership only when it can matter. */
export async function resolveBeaconAccess(
  beacon: BeaconAccessSubject,
  actor: BeaconAccessActor,
): Promise<BeaconAccess> {
  const needsMembership =
    !actor.isSuperuser &&
    beacon.organization_id === actor.orgId &&
    Boolean(beacon.project_id) &&
    beacon.owned_by !== actor.userId &&
    beacon.created_by !== actor.userId;
  const member = needsMembership
    ? await isProjectMember(beacon.project_id as string, actor.userId)
    : false;
  return evaluateBeaconAccess(beacon, actor, member);
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

/** WHERE condition for a slug, always scoped to one organization. */
export function slugInOrg(slug: string, orgId: string): SQL {
  return and(eq(beaconEntries.slug, slug), eq(beaconEntries.organization_id, orgId)) as SQL;
}

/**
 * WHERE condition for a beacon reference that is either a UUID or a slug.
 * UUIDs are globally unique, so they are matched as-is (the caller's access
 * check then decides). Slugs are only unique inside an org, so they always
 * resolve in the caller's org.
 */
export function beaconRefCondition(idOrSlug: string, orgId: string): SQL {
  return isUuid(idOrSlug) ? eq(beaconEntries.id, idOrSlug) : slugInOrg(idOrSlug, orgId);
}
