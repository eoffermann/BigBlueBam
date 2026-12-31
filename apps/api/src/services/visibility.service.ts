import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users } from '../db/schema/users.js';
import { organizations } from '../db/schema/organizations.js';
import { organizationMemberships } from '../db/schema/organization-memberships.js';
import { projects } from '../db/schema/projects.js';
import { tasks } from '../db/schema/tasks.js';
import { sprints } from '../db/schema/sprints.js';
import { projectMemberships } from '../db/schema/project-memberships.js';
import { resolveUserOrgRoles } from './role-resolver.js';
import {
  ENTITY_READ_GATE,
  askerPassesReadGate,
  type EntityReadGate,
} from './visibility-read-permission.js';
import { serviceAccountCreatorAllows } from './service-account-standing.js';
import {
  evaluateBinAssetAccess,
  isBookEventVisibleTo,
  isHelpdeskAgent,
  mayReadDashboard,
} from '@bigbluebam/shared';
import { userHoldsActiveHelpdeskAgentKey } from '../middleware/require-helpdesk-agent.js';
import {
  ticketFromSql,
  ticketOrgSql,
  ticketParticipantSql,
  ticketProjectMemberSql,
} from './helpdesk-ticket-access.js';
import {
  bondDealsStub,
  bondContactsStub,
  bondCompaniesStub,
  briefDocumentsStub,
  briefCollaboratorsStub,
  beaconEntriesStub,
  blueprintDiagramsStub,
  blueprintNodesStub,
  blueprintCollaboratorsStub,
  banterChannelsStub,
  banterMessagesStub,
  banterChannelMembershipsStub,
  bearingGoalsStub,
  bearingKeyResultsStub,
  boardsStub,
  boardCollaboratorsStub,
  bookEventsStub,
  bookCalendarsStub,
  bookEventAttendeesStub,
  billInvoicesStub,
  blankFormsStub,
  boltAutomationsStub,
  binAssetsStub,
  binFoldersStub,
  bayAssetsStub,
  blipTrackedAppsStub,
  blipSavedViewsStub,
  benchDashboardsStub,
  helpdeskUsersStub,
} from '../db/schema/peer-app-stubs/index.js';

/**
 * Visibility preflight service (AGENTIC_TODO §11, Wave 2).
 *
 * Decides whether a given asker user can see a given entity BEFORE an
 * agent surfaces it in a shared channel / reply. This intentionally
 * mirrors, but does not reuse, the per-app visibility predicates. An
 * agent running under its own service-account key reads the agent's
 * visibility, not the asker's, so the RLS / per-app filters in the
 * request pipeline are insufficient.
 *
 * Semantics:
 *  - Returns `{ allowed: true, reason: 'ok' }` when the asker can see
 *     the entity.
 *  - Returns `{ allowed: false, reason: '<specific>' }` otherwise.
 *  - `not_found` is returned both when the entity genuinely does not
 *     exist AND when the asker cannot see it for a cross-org reason
 *     that would leak existence (e.g. the entity lives in a different
 *     org). For within-org denials (no project membership, private
 *     document, owner gate) the reason is specific.
 *
 * Callers should treat every non-'ok' reason as "do not surface",
 * and should use the specific reason only for telemetry and for
 * deciding whether to escalate to a human asker.
 */

export type VisibilityEntityType =
  | 'bam.task'
  | 'bam.project'
  | 'bam.sprint'
  | 'helpdesk.ticket'
  | 'bond.deal'
  | 'bond.contact'
  | 'bond.company'
  | 'brief.document'
  | 'beacon.entry'
  | 'blueprint.diagram'
  | 'blueprint.node'
  // Banter Feed entity-type registration (banter-feed-design-document.md §16)
  | 'banter.message'
  | 'banter.channel'
  | 'bearing.goal'
  | 'bearing.kr'
  | 'board.board'
  | 'book.event'
  | 'bill.invoice'
  | 'blank.form'
  | 'bolt.rule'
  | 'bin.asset'
  | 'bin.folder'
  | 'bay.asset'
  // Blip telemetry entity-type registration (BigBlueBam_Blip_Design_Document.md §2)
  | 'blip.tracked_app'
  | 'blip.saved_view'
  | 'bench.dashboard'
  | 'helpdesk.user';

export const SUPPORTED_ENTITY_TYPES: readonly VisibilityEntityType[] = [
  'bam.task',
  'bam.project',
  'bam.sprint',
  'helpdesk.ticket',
  'bond.deal',
  'bond.contact',
  'bond.company',
  'brief.document',
  'beacon.entry',
  'blueprint.diagram',
  'blueprint.node',
  // Banter Feed entity-type registration (banter-feed-design-document.md §16)
  'banter.message',
  'banter.channel',
  'bearing.goal',
  'bearing.kr',
  'board.board',
  'book.event',
  'bill.invoice',
  'blank.form',
  'bolt.rule',
  'bin.asset',
  'bin.folder',
  'bay.asset',
  // Blip telemetry entity-type registration (BigBlueBam_Blip_Design_Document.md §2)
  'blip.tracked_app',
  'blip.saved_view',
  'bench.dashboard',
  'helpdesk.user',
] as const;

export type PreflightReason =
  | 'ok'
  | 'not_found'
  | 'cross_org'
  | 'not_project_member'
  | 'private_document_no_collaborator'
  | 'bond_restricted_role_not_owner'
  | 'beacon_private_not_owner'
  | 'beacon_project_not_member'
  | 'banter_not_channel_member'
  | 'board_private_no_collaborator'
  | 'blueprint_private_no_collaborator'
  | 'bin_private_not_owner'
  /**
   * A Book event on a calendar the asker may not see (another user's
   * personal calendar) that the asker neither created nor attends.
   */
  | 'book_event_not_visible'
  /** Another user's Private Bench dashboard, to an asker who is not an org admin. */
  | 'bench_private_not_owner'
  /** A helpdesk user (customer account), to an asker who is not a helpdesk agent. */
  | 'helpdesk_agent_required'
  /**
   * The asker fails the read gate the entity's REST route enforces
   * (visibility-read-permission.ts): below the org-viewer floor, or a role
   * that lacks the read permission.
   */
  | 'role_lacks_read_permission'
  | 'unsupported_entity_type';

export interface PreflightResult {
  allowed: boolean;
  reason: PreflightReason;
  entity_org_id?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface AskerContext {
  id: string;
  /**
   * Org the read gate falls back to when a result carries no entity org:
   * the scope org when the check is scoped, otherwise the home org
   * (users.org_id). Never used as membership. (An unlinked helpdesk ticket
   * is labelled with its requester's org, not with this.)
   */
  label_org_id: string;
  /**
   * org_id -> role, for every live org the asker holds a membership in.
   * When the check is scoped to one org, only that org (if the asker is a
   * member of it).
   */
  org_roles: Map<string, string>;
  is_superuser: boolean;
}

export interface PreflightOptions {
  /**
   * Limit the check to this one org: an entity in any other org is
   * not_found even when the asker is also a member there. Callers that
   * answer on behalf of a request pass the request's active org
   * (request.user.active_org_id), so a session or API key acting in org A
   * never reads, links or confirms entities in another org the user also
   * belongs to. Omit only for callers that are not bound to one org.
   */
  scopeOrgId?: string | null;
}

async function loadAsker(
  askerUserId: string,
  opts: PreflightOptions = {},
): Promise<AskerContext | null> {
  const rows = await db
    .select({
      id: users.id,
      org_id: users.org_id,
      is_superuser: users.is_superuser,
      kind: users.kind,
      created_by: users.created_by,
    })
    .from(users)
    .where(eq(users.id, askerUserId))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  // A service account whose creator is no longer a member or above in the
  // org it acts in is treated as unknown, so it sees nothing
  // (service-account-standing.ts). Unscoped checks use the home org.
  if (!(await serviceAccountCreatorAllows(row, opts.scopeOrgId ?? row.org_id))) return null;
  // The asker may belong to several orgs; each entity is checked against
  // membership in its own org. Roles come from the org-scope group rows
  // (Wave E.F); a custom group counts as 'member', and a membership without
  // a group row as 'guest' (fail closed), as the auth plugins read it.
  const [memberships, roles] = await Promise.all([
    db
      .select({ org_id: organizationMemberships.org_id })
      .from(organizationMemberships)
      .innerJoin(organizations, eq(organizations.id, organizationMemberships.org_id))
      .where(and(eq(organizationMemberships.user_id, row.id), isNull(organizations.deleted_at))),
    resolveUserOrgRoles(row.id),
  ]);
  const scoped = opts.scopeOrgId !== undefined;
  const orgRoles = new Map<string, string>();
  for (const m of memberships) {
    if (scoped && m.org_id !== opts.scopeOrgId) continue;
    orgRoles.set(m.org_id, roles.get(m.org_id) ?? 'guest');
  }
  // A SuperUser may act in any org without a membership (the same rule as
  // the auth plugins and Brief/Board can-read) and counts as its owner.
  if (scoped && opts.scopeOrgId && row.is_superuser && !orgRoles.has(opts.scopeOrgId)) {
    orgRoles.set(opts.scopeOrgId, 'owner');
  }
  return {
    id: row.id,
    label_org_id: scoped ? (opts.scopeOrgId ?? row.org_id) : row.org_id,
    org_roles: orgRoles,
    is_superuser: row.is_superuser,
  };
}

/** True when the asker holds a membership in `orgId`. */
function inOrg(asker: AskerContext, orgId: string | null | undefined): boolean {
  return !!orgId && asker.org_roles.has(orgId);
}

/** The asker's role in `orgId` (callers check inOrg first). */
function roleIn(asker: AskerContext, orgId: string): string {
  return asker.org_roles.get(orgId) ?? 'guest';
}

function isOrgAdmin(role: string): boolean {
  return role === 'owner' || role === 'admin';
}

async function isProjectMember(
  projectId: string,
  askerUserId: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: projectMemberships.id })
    .from(projectMemberships)
    .where(
      and(
        eq(projectMemberships.project_id, projectId),
        eq(projectMemberships.user_id, askerUserId),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

async function getUserProjectIds(userId: string): Promise<string[]> {
  const rows = await db
    .select({ project_id: projectMemberships.project_id })
    .from(projectMemberships)
    .where(eq(projectMemberships.user_id, userId));
  return rows.map((r) => r.project_id);
}

// ---------------------------------------------------------------------------
// bam.project / bam.task / bam.sprint
// ---------------------------------------------------------------------------

async function preflightBamProject(
  asker: AskerContext,
  projectId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({ id: projects.id, org_id: projects.org_id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  const project = rows[0];
  if (!project) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, project.org_id)) {
    return { allowed: false, reason: 'not_found' }; // cross-org - do not disclose
  }

  // Org admins/owners can see any project in their own org.
  if (isOrgAdmin(roleIn(asker, project.org_id))) {
    return { allowed: true, reason: 'ok', entity_org_id: project.org_id };
  }

  const member = await isProjectMember(project.id, asker.id);
  if (!member) {
    return {
      allowed: false,
      reason: 'not_project_member',
      entity_org_id: project.org_id,
    };
  }
  return { allowed: true, reason: 'ok', entity_org_id: project.org_id };
}

async function preflightBamTask(
  asker: AskerContext,
  taskId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: tasks.id,
      project_id: tasks.project_id,
      org_id: projects.org_id,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.project_id))
    .where(eq(tasks.id, taskId))
    .limit(1);

  const task = rows[0];
  if (!task) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, task.org_id)) {
    return { allowed: false, reason: 'not_found' };
  }

  if (isOrgAdmin(roleIn(asker, task.org_id))) {
    return { allowed: true, reason: 'ok', entity_org_id: task.org_id };
  }

  const member = await isProjectMember(task.project_id, asker.id);
  if (!member) {
    return {
      allowed: false,
      reason: 'not_project_member',
      entity_org_id: task.org_id,
    };
  }
  return { allowed: true, reason: 'ok', entity_org_id: task.org_id };
}

async function preflightBamSprint(
  asker: AskerContext,
  sprintId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: sprints.id,
      project_id: sprints.project_id,
      org_id: projects.org_id,
    })
    .from(sprints)
    .innerJoin(projects, eq(projects.id, sprints.project_id))
    .where(eq(sprints.id, sprintId))
    .limit(1);

  const sprint = rows[0];
  if (!sprint) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, sprint.org_id)) {
    return { allowed: false, reason: 'not_found' };
  }

  if (isOrgAdmin(roleIn(asker, sprint.org_id))) {
    return { allowed: true, reason: 'ok', entity_org_id: sprint.org_id };
  }

  const member = await isProjectMember(sprint.project_id, asker.id);
  if (!member) {
    return {
      allowed: false,
      reason: 'not_project_member',
      entity_org_id: sprint.org_id,
    };
  }
  return { allowed: true, reason: 'ok', entity_org_id: sprint.org_id };
}

// ---------------------------------------------------------------------------
// helpdesk.ticket
// ---------------------------------------------------------------------------
//
// The rule (who sees a ticket, and which org it is in) is written once in
// helpdesk-ticket-access.ts, shared with the unified activity gate. In
// short: the ticket is in its project's org when linked, else its
// requester's org; inside that org helpdesk agents and participants see
// it, and for a linked ticket so do members of its project. A denial in
// the ticket's org is not_project_member for a linked ticket and not_found
// for an unlinked one; outside the ticket's org it is always not_found.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function preflightHelpdeskTicket(
  asker: AskerContext,
  ticketId: string,
): Promise<PreflightResult> {
  if (!UUID_RE.test(ticketId)) return { allowed: false, reason: 'not_found' };
  const result = await db.execute(sql`
    SELECT t.project_id,
           ${ticketOrgSql()} AS org_id,
           ${ticketParticipantSql(asker.id)} AS is_participant,
           ${ticketProjectMemberSql(asker.id)} AS is_project_member
      FROM ${ticketFromSql()}
     WHERE t.id = ${ticketId}
     LIMIT 1`);
  const rows = (Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])) as Array<{
    project_id: string | null;
    org_id: string | null;
    is_participant: boolean;
    is_project_member: boolean;
  }>;
  const ticket = rows[0];
  if (!ticket || !ticket.org_id || !inOrg(asker, ticket.org_id)) {
    return { allowed: false, reason: 'not_found' };
  }

  const orgId = ticket.org_id;
  const ok: PreflightResult = { allowed: true, reason: 'ok', entity_org_id: orgId };
  const facts = { isSuperuser: asker.is_superuser, isMember: true, orgRole: roleIn(asker, orgId) };
  if (isHelpdeskAgent({ ...facts, hasActiveAgentKey: false })) return ok;
  if (ticket.is_participant === true || ticket.is_project_member === true) return ok;
  if (
    isHelpdeskAgent({ ...facts, hasActiveAgentKey: true }) &&
    (await userHoldsActiveHelpdeskAgentKey(asker.id, orgId))
  ) {
    return ok;
  }
  return ticket.project_id
    ? { allowed: false, reason: 'not_project_member', entity_org_id: orgId }
    : { allowed: false, reason: 'not_found' };
}

// ---------------------------------------------------------------------------
// helpdesk.user
// ---------------------------------------------------------------------------
//
// A helpdesk user is a customer account (email, display name, verification
// state). helpdesk-api shows customer accounts only to helpdesk agents
// (upserts go through requireHelpdeskAdmin; tickets name their requester
// only to agents and participants), so the rule is the helpdesk agent rule
// (@bigbluebam/shared helpdesk-agent.ts) in the account's org: owner, admin,
// SuperUser, or a member with a live helpdesk agent key. A legacy row with
// no org is not_found.

async function preflightHelpdeskUser(
  asker: AskerContext,
  helpdeskUserId: string,
): Promise<PreflightResult> {
  if (!UUID_RE.test(helpdeskUserId)) return { allowed: false, reason: 'not_found' };
  const rows = await db
    .select({ id: helpdeskUsersStub.id, org_id: helpdeskUsersStub.org_id })
    .from(helpdeskUsersStub)
    .where(eq(helpdeskUsersStub.id, helpdeskUserId))
    .limit(1);
  const account = rows[0];
  if (!account || !account.org_id || !inOrg(asker, account.org_id)) {
    return { allowed: false, reason: 'not_found' };
  }
  const orgId = account.org_id;
  const facts = { isSuperuser: asker.is_superuser, isMember: true, orgRole: roleIn(asker, orgId) };
  if (isHelpdeskAgent({ ...facts, hasActiveAgentKey: false })) {
    return { allowed: true, reason: 'ok', entity_org_id: orgId };
  }
  if (
    isHelpdeskAgent({ ...facts, hasActiveAgentKey: true }) &&
    (await userHoldsActiveHelpdeskAgentKey(asker.id, orgId))
  ) {
    return { allowed: true, reason: 'ok', entity_org_id: orgId };
  }
  return { allowed: false, reason: 'helpdesk_agent_required', entity_org_id: orgId };
}

// ---------------------------------------------------------------------------
// bond.deal / bond.contact / bond.company
// ---------------------------------------------------------------------------
//
// Bond rule (mirroring the STRICTER list-endpoint filter - see pre-existing
// inconsistency noted in visibility-tools docs):
//  - Same-org is required.
//  - Role owner/admin: visible if same org.
//  - Every other role (member, viewer, guest, anything unknown): visible if
//     same org AND owner_id === asker.id.
//     (bond.company has no owner_id, so only the org match gates it.)
// Same allow-list as bond-api's apps/bond-api/src/lib/own-only.ts; keep the
// two in step. The asker's role must also hold the Bond read id
// (preflightAccess, visibility-read-permission.ts).

function isBondRestrictedRole(role: string): boolean {
  return !isOrgAdmin(role);
}

interface BondOwnedRow {
  organization_id: string;
  owner_id: string | null;
  deleted_at: Date | null;
}

/** The bond.deal / bond.contact rule for one looked-up row (single or bulk lookup). */
function decideBondOwned(asker: AskerContext, row: BondOwnedRow | undefined): PreflightResult {
  if (!row || row.deleted_at) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, row.organization_id)) {
    return { allowed: false, reason: 'not_found' };
  }
  if (isBondRestrictedRole(roleIn(asker, row.organization_id)) && row.owner_id !== asker.id) {
    return {
      allowed: false,
      reason: 'bond_restricted_role_not_owner',
      entity_org_id: row.organization_id,
    };
  }
  return { allowed: true, reason: 'ok', entity_org_id: row.organization_id };
}

async function preflightBondDeal(
  asker: AskerContext,
  dealId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: bondDealsStub.id,
      organization_id: bondDealsStub.organization_id,
      owner_id: bondDealsStub.owner_id,
      deleted_at: bondDealsStub.deleted_at,
    })
    .from(bondDealsStub)
    .where(eq(bondDealsStub.id, dealId))
    .limit(1);
  return decideBondOwned(asker, rows[0]);
}

async function preflightBondContact(
  asker: AskerContext,
  contactId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: bondContactsStub.id,
      organization_id: bondContactsStub.organization_id,
      owner_id: bondContactsStub.owner_id,
      deleted_at: bondContactsStub.deleted_at,
    })
    .from(bondContactsStub)
    .where(eq(bondContactsStub.id, contactId))
    .limit(1);
  return decideBondOwned(asker, rows[0]);
}

async function preflightBondCompany(
  asker: AskerContext,
  companyId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: bondCompaniesStub.id,
      organization_id: bondCompaniesStub.organization_id,
      deleted_at: bondCompaniesStub.deleted_at,
    })
    .from(bondCompaniesStub)
    .where(eq(bondCompaniesStub.id, companyId))
    .limit(1);

  const company = rows[0];
  if (!company || company.deleted_at) {
    return { allowed: false, reason: 'not_found' };
  }
  if (!inOrg(asker, company.organization_id)) {
    return { allowed: false, reason: 'not_found' };
  }

  // Companies have no owner_id: org match is the entire rule.
  return {
    allowed: true,
    reason: 'ok',
    entity_org_id: company.organization_id,
  };
}

// ---------------------------------------------------------------------------
// brief.document
// ---------------------------------------------------------------------------
//
// Mirrors apps/brief-api/src/services/document.service.ts :: documentVisibilityPredicate.
// The asker's role must also hold brief.document.get (preflightAccess,
// visibility-read-permission.ts), so a guest is refused every document.
//  - visibility='organization': any org member.
//  - visibility='private':      creator or explicit collaborator.
//  - visibility='project':      creator, collaborator, or project member.

interface BriefDocumentRow {
  id: string;
  org_id: string;
  project_id: string | null;
  created_by: string | null;
  visibility: string;
}

/**
 * Lookups a rule may need beyond the entity row. A single check queries
 * them as it goes; a bulk check answers them from rows it loaded up front.
 */
interface AskerLinkLookups {
  isCollaborator(entityId: string): Promise<boolean>;
  isProjectMember(projectId: string): Promise<boolean>;
}

/** The brief.document rule for one looked-up row (single or bulk lookup). */
async function decideBriefDocument(
  asker: AskerContext,
  doc: BriefDocumentRow | undefined,
  lookups: AskerLinkLookups,
): Promise<PreflightResult> {
  if (!doc) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, doc.org_id)) {
    return { allowed: false, reason: 'not_found' };
  }

  if (doc.visibility === 'organization') {
    return { allowed: true, reason: 'ok', entity_org_id: doc.org_id };
  }

  if (doc.created_by === asker.id) {
    return { allowed: true, reason: 'ok', entity_org_id: doc.org_id };
  }

  const isCollaborator = await lookups.isCollaborator(doc.id);

  if (doc.visibility === 'private') {
    if (isCollaborator) {
      return { allowed: true, reason: 'ok', entity_org_id: doc.org_id };
    }
    return {
      allowed: false,
      reason: 'private_document_no_collaborator',
      entity_org_id: doc.org_id,
    };
  }

  // visibility === 'project'
  if (isCollaborator) {
    return { allowed: true, reason: 'ok', entity_org_id: doc.org_id };
  }
  if (doc.project_id) {
    const member = await lookups.isProjectMember(doc.project_id);
    if (member) {
      return { allowed: true, reason: 'ok', entity_org_id: doc.org_id };
    }
  }
  return {
    allowed: false,
    reason: 'not_project_member',
    entity_org_id: doc.org_id,
  };
}

/** Lookups for a single check: one query each, when the rule asks. */
function singleLinkLookups(asker: AskerContext): AskerLinkLookups {
  return {
    async isCollaborator(documentId) {
      const collabRows = await db
        .select({ id: briefCollaboratorsStub.id })
        .from(briefCollaboratorsStub)
        .where(
          and(
            eq(briefCollaboratorsStub.document_id, documentId),
            eq(briefCollaboratorsStub.user_id, asker.id),
          ),
        )
        .limit(1);
      return collabRows.length > 0;
    },
    isProjectMember: (projectId) => isProjectMember(projectId, asker.id),
  };
}

async function preflightBriefDocument(
  asker: AskerContext,
  documentId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: briefDocumentsStub.id,
      org_id: briefDocumentsStub.org_id,
      project_id: briefDocumentsStub.project_id,
      created_by: briefDocumentsStub.created_by,
      visibility: briefDocumentsStub.visibility,
    })
    .from(briefDocumentsStub)
    .where(eq(briefDocumentsStub.id, documentId))
    .limit(1);
  return decideBriefDocument(asker, rows[0], singleLinkLookups(asker));
}

// ---------------------------------------------------------------------------
// beacon.entry
// ---------------------------------------------------------------------------
//
// Mirrors apps/beacon-api/src/services/graph.service.ts visibility filter.
// The asker's role must also hold beacon.beacon.get (preflightAccess,
// visibility-read-permission.ts), so a guest is refused every entry.
//  - visibility='Organization': any org member.
//  - visibility='Private':      owned_by or created_by.
//  - visibility='Project':      owned_by, created_by, or project member.
//  - visibility='Public' is allowed (rarely used, same-org gate still applies
//     since we do not support cross-tenant public beacons in Wave 2).

interface BeaconEntryRow {
  organization_id: string;
  project_id: string | null;
  created_by: string | null;
  owned_by: string | null;
  visibility: string;
}

async function preflightBeaconEntry(
  asker: AskerContext,
  entryId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: beaconEntriesStub.id,
      organization_id: beaconEntriesStub.organization_id,
      project_id: beaconEntriesStub.project_id,
      created_by: beaconEntriesStub.created_by,
      owned_by: beaconEntriesStub.owned_by,
      visibility: beaconEntriesStub.visibility,
    })
    .from(beaconEntriesStub)
    .where(eq(beaconEntriesStub.id, entryId))
    .limit(1);
  return decideBeaconEntry(asker, rows[0], singleLinkLookups(asker));
}

/** The beacon.entry rule for one looked-up row (single or bulk lookup). */
async function decideBeaconEntry(
  asker: AskerContext,
  entry: BeaconEntryRow | undefined,
  lookups: AskerLinkLookups,
): Promise<PreflightResult> {
  if (!entry) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, entry.organization_id)) {
    return { allowed: false, reason: 'not_found' };
  }

  if (entry.visibility === 'Organization' || entry.visibility === 'Public') {
    return {
      allowed: true,
      reason: 'ok',
      entity_org_id: entry.organization_id,
    };
  }

  if (entry.visibility === 'Private') {
    if (entry.owned_by === asker.id || entry.created_by === asker.id) {
      return {
        allowed: true,
        reason: 'ok',
        entity_org_id: entry.organization_id,
      };
    }
    return {
      allowed: false,
      reason: 'beacon_private_not_owner',
      entity_org_id: entry.organization_id,
    };
  }

  // visibility === 'Project'
  if (entry.owned_by === asker.id || entry.created_by === asker.id) {
    return {
      allowed: true,
      reason: 'ok',
      entity_org_id: entry.organization_id,
    };
  }
  if (entry.project_id) {
    const member = await lookups.isProjectMember(entry.project_id);
    if (member) {
      return {
        allowed: true,
        reason: 'ok',
        entity_org_id: entry.organization_id,
      };
    }
  }
  return {
    allowed: false,
    reason: 'beacon_project_not_member',
    entity_org_id: entry.organization_id,
  };
}

// ---------------------------------------------------------------------------
// blueprint.diagram / blueprint.node
// ---------------------------------------------------------------------------
//
// Mirrors who can read a diagram in blueprint-api (diagram.service.ts,
// accessLevelFor / assertCanRead). Keep the two in step:
//   - another org: not_found
//   - the creator: always
//   - private: collaborators only; org admins and SuperUsers need a
//     collaborator row too
//   - project with a project: org admins/owners, SuperUsers, members of
//     the project and collaborators
//   - organization, or project with no project: every org member
//
// blueprint.node is a thin wrapper around blueprint.diagram: a node is
// reachable iff its parent diagram is.

interface BlueprintDiagramRow {
  id: string;
  org_id: string;
  project_id: string | null;
  created_by: string | null;
  visibility: string;
}

async function isBlueprintCollaborator(diagramId: string, userId: string): Promise<boolean> {
  const rows = await db
    .select({ id: blueprintCollaboratorsStub.id })
    .from(blueprintCollaboratorsStub)
    .where(
      and(
        eq(blueprintCollaboratorsStub.diagram_id, diagramId),
        eq(blueprintCollaboratorsStub.user_id, userId),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

async function blueprintDiagramAccess(
  asker: AskerContext,
  diagram: BlueprintDiagramRow,
): Promise<PreflightResult> {
  if (!inOrg(asker, diagram.org_id)) {
    return { allowed: false, reason: 'not_found' };
  }
  const ok: PreflightResult = { allowed: true, reason: 'ok', entity_org_id: diagram.org_id };
  if (diagram.created_by === asker.id) return ok;

  if (diagram.visibility === 'private') {
    if (await isBlueprintCollaborator(diagram.id, asker.id)) return ok;
    return {
      allowed: false,
      reason: 'blueprint_private_no_collaborator',
      entity_org_id: diagram.org_id,
    };
  }

  if (diagram.visibility === 'project' && diagram.project_id) {
    if (asker.is_superuser || isOrgAdmin(roleIn(asker, diagram.org_id))) return ok;
    if (await isProjectMember(diagram.project_id, asker.id)) return ok;
    if (await isBlueprintCollaborator(diagram.id, asker.id)) return ok;
    return { allowed: false, reason: 'not_project_member', entity_org_id: diagram.org_id };
  }

  return ok;
}

async function preflightBlueprintDiagram(
  asker: AskerContext,
  diagramId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: blueprintDiagramsStub.id,
      org_id: blueprintDiagramsStub.org_id,
      project_id: blueprintDiagramsStub.project_id,
      created_by: blueprintDiagramsStub.created_by,
      visibility: blueprintDiagramsStub.visibility,
    })
    .from(blueprintDiagramsStub)
    .where(eq(blueprintDiagramsStub.id, diagramId))
    .limit(1);

  const diagram = rows[0];
  if (!diagram) return { allowed: false, reason: 'not_found' };
  return blueprintDiagramAccess(asker, diagram);
}

async function preflightBlueprintNode(
  asker: AskerContext,
  nodeId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: blueprintDiagramsStub.id,
      org_id: blueprintDiagramsStub.org_id,
      project_id: blueprintDiagramsStub.project_id,
      created_by: blueprintDiagramsStub.created_by,
      visibility: blueprintDiagramsStub.visibility,
    })
    .from(blueprintNodesStub)
    .innerJoin(
      blueprintDiagramsStub,
      eq(blueprintDiagramsStub.id, blueprintNodesStub.diagram_id),
    )
    .where(eq(blueprintNodesStub.id, nodeId))
    .limit(1);

  const diagram = rows[0];
  if (!diagram) return { allowed: false, reason: 'not_found' };
  return blueprintDiagramAccess(asker, diagram);
}

// ===========================================================================
// Banter Feed entity-type registration (banter-feed-design-document.md §16)
// ===========================================================================
// These branches let the Feed's can_access gate (§4.1) admit entities from the
// rest of the suite. Without them, those sources deny-by-default and the
// cross-app half of the feed is dark.

// ---------------------------------------------------------------------------
// banter.channel / banter.message
// ---------------------------------------------------------------------------
//
// Mirrors apps/banter-api/src/middleware/channel-auth.ts :: requireChannelMember:
//  - cross-org → not_found (do not leak existence).
//  - archived channel → not_found for non-SuperUsers (archived channels are
//     invisible to members; SuperUsers bypass to inspect/un-archive).
//  - SuperUsers bypass the membership requirement entirely.
//  - PUBLIC channels are org-readable: any member of the org may read them
//     without joining (the read-gate and this preflight allow it; the Feed
//     surfaces them, gated by the followed/unfollowed subscription). Membership
//     is only required for PRIVATE channels (non-members get not_found).
//  - NB: org admins/owners who are NOT channel members are NOT elevated for
//     ADMIN actions (the P2-15 finding: requireChannelAdmin still needs a real
//     admin/owner membership), so we deliberately do NOT apply a generic
//     isOrgAdmin bypass here.
//
// A banter.message inherits its parent channel's access (and must not be
// soft-deleted).

interface BanterChannelRow {
  id: string;
  org_id: string;
  type: string;
  is_archived: boolean;
}

async function banterChannelAccess(
  asker: AskerContext,
  channel: BanterChannelRow,
): Promise<PreflightResult> {
  if (!inOrg(asker, channel.org_id)) {
    return { allowed: false, reason: 'not_found' };
  }
  // SuperUsers bypass membership and the archived gate.
  if (asker.is_superuser) {
    return { allowed: true, reason: 'ok', entity_org_id: channel.org_id };
  }
  if (channel.is_archived) {
    return { allowed: false, reason: 'not_found' };
  }

  const memberRows = await db
    .select({ id: banterChannelMembershipsStub.id })
    .from(banterChannelMembershipsStub)
    .where(
      and(
        eq(banterChannelMembershipsStub.channel_id, channel.id),
        eq(banterChannelMembershipsStub.user_id, asker.id),
      ),
    )
    .limit(1);

  if (memberRows.length > 0) {
    return { allowed: true, reason: 'ok', entity_org_id: channel.org_id };
  }

  // Non-member. PUBLIC channels are org-readable: any member of the org (the
  // org match is already established above) may read them, so the Feed can
  // surface and the reader can open them. Private/DM channels still return
  // not_found (leak-safe) to non-members. Guests only read the channels they
  // were added to, unless the org sets banter_settings.allow_guest_access
  // (same rule as apps/banter-api/src/lib/guest-access.ts).
  if (channel.type === 'public') {
    if (roleIn(asker, channel.org_id) === 'guest' && !(await banterAllowsGuestAccess(channel.org_id))) {
      return { allowed: false, reason: 'not_found' };
    }
    return { allowed: true, reason: 'ok', entity_org_id: channel.org_id };
  }
  return { allowed: false, reason: 'not_found' };
}

/** banter_settings.allow_guest_access for an org (default false, no row = false). */
async function banterAllowsGuestAccess(orgId: string): Promise<boolean> {
  try {
    const rows = await db.execute(
      sql`SELECT allow_guest_access FROM banter_settings WHERE org_id = ${orgId} LIMIT 1`,
    );
    const list = (Array.isArray(rows) ? rows : ((rows as { rows?: unknown[] }).rows ?? [])) as Array<{
      allow_guest_access?: boolean;
    }>;
    return list[0]?.allow_guest_access === true;
  } catch {
    return false;
  }
}

async function preflightBanterChannel(
  asker: AskerContext,
  channelId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: banterChannelsStub.id,
      org_id: banterChannelsStub.org_id,
      type: banterChannelsStub.type,
      is_archived: banterChannelsStub.is_archived,
    })
    .from(banterChannelsStub)
    .where(eq(banterChannelsStub.id, channelId))
    .limit(1);

  const channel = rows[0];
  if (!channel) return { allowed: false, reason: 'not_found' };
  return banterChannelAccess(asker, channel);
}

async function preflightBanterMessage(
  asker: AskerContext,
  messageId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: banterMessagesStub.id,
      is_deleted: banterMessagesStub.is_deleted,
      channel_id: banterChannelsStub.id,
      org_id: banterChannelsStub.org_id,
      type: banterChannelsStub.type,
      is_archived: banterChannelsStub.is_archived,
    })
    .from(banterMessagesStub)
    .innerJoin(
      banterChannelsStub,
      eq(banterChannelsStub.id, banterMessagesStub.channel_id),
    )
    .where(eq(banterMessagesStub.id, messageId))
    .limit(1);

  const msg = rows[0];
  if (!msg || msg.is_deleted) return { allowed: false, reason: 'not_found' };
  return banterChannelAccess(asker, {
    id: msg.channel_id,
    org_id: msg.org_id,
    type: msg.type,
    is_archived: msg.is_archived,
  });
}

// ---------------------------------------------------------------------------
// bearing.goal / bearing.kr
// ---------------------------------------------------------------------------
//
// Bearing has no per-goal visibility enum: apps/bearing-api/src/middleware/
// authorize.ts gates reads on org match only, so any org member whose role
// holds bearing.goal.get (bearing.key_result.get for a key result) can read
// any goal in their org; preflightAccess checks the role after this rule.
// A key result inherits its parent goal's visibility.

async function preflightBearingGoal(
  asker: AskerContext,
  goalId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: bearingGoalsStub.id,
      organization_id: bearingGoalsStub.organization_id,
    })
    .from(bearingGoalsStub)
    .where(eq(bearingGoalsStub.id, goalId))
    .limit(1);

  const goal = rows[0];
  if (!goal) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, goal.organization_id)) {
    return { allowed: false, reason: 'not_found' };
  }
  return { allowed: true, reason: 'ok', entity_org_id: goal.organization_id };
}

async function preflightBearingKr(
  asker: AskerContext,
  krId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: bearingKeyResultsStub.id,
      organization_id: bearingGoalsStub.organization_id,
    })
    .from(bearingKeyResultsStub)
    .innerJoin(
      bearingGoalsStub,
      eq(bearingGoalsStub.id, bearingKeyResultsStub.goal_id),
    )
    .where(eq(bearingKeyResultsStub.id, krId))
    .limit(1);

  const kr = rows[0];
  if (!kr) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, kr.organization_id)) {
    return { allowed: false, reason: 'not_found' };
  }
  return { allowed: true, reason: 'ok', entity_org_id: kr.organization_id };
}

// ---------------------------------------------------------------------------
// board.board
// ---------------------------------------------------------------------------
//
// Mirrors apps/board-api/src/services/board.service.ts :: visibilityFilter.
// The asker's role must also hold board.board.get (preflightAccess,
// visibility-read-permission.ts), so a guest is refused every board.
//  - visibility='organization': any org member.
//  - visibility='private':      creator or explicit collaborator (NO org-admin
//     bypass, matching brief.document private semantics).
//  - visibility='project':      creator, collaborator, or project member.
// Archive is a list-hiding state, not an access gate: an early contributor can
// still open an archived board, so archived_at does not deny here.

async function preflightBoardBoard(
  asker: AskerContext,
  boardId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: boardsStub.id,
      org_id: boardsStub.organization_id,
      project_id: boardsStub.project_id,
      created_by: boardsStub.created_by,
      visibility: boardsStub.visibility,
    })
    .from(boardsStub)
    .where(eq(boardsStub.id, boardId))
    .limit(1);

  const board = rows[0];
  if (!board) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, board.org_id)) {
    return { allowed: false, reason: 'not_found' };
  }

  if (board.visibility === 'organization') {
    return { allowed: true, reason: 'ok', entity_org_id: board.org_id };
  }
  if (board.created_by === asker.id) {
    return { allowed: true, reason: 'ok', entity_org_id: board.org_id };
  }

  const collabRows = await db
    .select({ id: boardCollaboratorsStub.id })
    .from(boardCollaboratorsStub)
    .where(
      and(
        eq(boardCollaboratorsStub.board_id, board.id),
        eq(boardCollaboratorsStub.user_id, asker.id),
      ),
    )
    .limit(1);
  const isCollaborator = collabRows.length > 0;

  if (board.visibility === 'private') {
    if (isCollaborator) {
      return { allowed: true, reason: 'ok', entity_org_id: board.org_id };
    }
    return {
      allowed: false,
      reason: 'board_private_no_collaborator',
      entity_org_id: board.org_id,
    };
  }

  // visibility === 'project'
  if (isCollaborator) {
    return { allowed: true, reason: 'ok', entity_org_id: board.org_id };
  }
  if (board.project_id) {
    const member = await isProjectMember(board.project_id, asker.id);
    if (member) {
      return { allowed: true, reason: 'ok', entity_org_id: board.org_id };
    }
  }
  return {
    allowed: false,
    reason: 'not_project_member',
    entity_org_id: board.org_id,
  };
}

// ---------------------------------------------------------------------------
// book.event
// ---------------------------------------------------------------------------
//
// book_events.visibility is a free/busy status, not a privacy enum. Who may
// see an event is the rule book-api applies to every event read (listEvents,
// getEvent, the timeline): isBookEventVisibleTo in @bigbluebam/shared
// (book-calendar-visibility.ts), the one definition both use. The event's
// calendar is the asker's own or a shared type (team, project, bureau), or
// the asker created the event or attends it. Org admins are not elevated:
// GET /events/:id answers 404 for another user's personal event to them
// too. preflightAccess then applies the route's viewer floor and
// book.event.get (visibility-read-permission.ts).

async function preflightBookEvent(
  asker: AskerContext,
  eventId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: bookEventsStub.id,
      organization_id: bookEventsStub.organization_id,
      calendar_id: bookEventsStub.calendar_id,
      created_by: bookEventsStub.created_by,
    })
    .from(bookEventsStub)
    .where(eq(bookEventsStub.id, eventId))
    .limit(1);

  const event = rows[0];
  if (!event) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, event.organization_id)) {
    return { allowed: false, reason: 'not_found' };
  }

  const loadCalendar = async () => {
    const calendarRows = await db
      .select({
        calendar_type: bookCalendarsStub.calendar_type,
        owner_user_id: bookCalendarsStub.owner_user_id,
      })
      .from(bookCalendarsStub)
      .where(eq(bookCalendarsStub.id, event.calendar_id))
      .limit(1);
    return calendarRows[0] ?? null;
  };
  const calendar = event.created_by === asker.id ? null : await loadCalendar();
  const visible = await isBookEventVisibleTo(
    { created_by: event.created_by, calendar },
    asker.id,
    async () => {
      const attendeeRows = await db
        .select({ id: bookEventAttendeesStub.id })
        .from(bookEventAttendeesStub)
        .where(
          and(
            eq(bookEventAttendeesStub.event_id, event.id),
            eq(bookEventAttendeesStub.user_id, asker.id),
          ),
        )
        .limit(1);
      return attendeeRows.length > 0;
    },
  );
  if (!visible) {
    return { allowed: false, reason: 'book_event_not_visible', entity_org_id: event.organization_id };
  }
  return { allowed: true, reason: 'ok', entity_org_id: event.organization_id };
}

// ---------------------------------------------------------------------------
// bill.invoice
// ---------------------------------------------------------------------------
//
// No per-invoice visibility enum: org match is the entity rule. preflightAccess
// then applies the route's viewer floor and bill.invoice.get
// (visibility-read-permission.ts), so a guest is refused as over REST.

async function preflightBillInvoice(
  asker: AskerContext,
  invoiceId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: billInvoicesStub.id,
      organization_id: billInvoicesStub.organization_id,
    })
    .from(billInvoicesStub)
    .where(eq(billInvoicesStub.id, invoiceId))
    .limit(1);

  const invoice = rows[0];
  if (!invoice) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, invoice.organization_id)) {
    return { allowed: false, reason: 'not_found' };
  }
  return {
    allowed: true,
    reason: 'ok',
    entity_org_id: invoice.organization_id,
  };
}

// ---------------------------------------------------------------------------
// blank.form
// ---------------------------------------------------------------------------
//
// Mirrors apps/blank-api/src/services/form.service.ts visibility enforcement:
//  - visibility='public': readable by anyone (within the org for our purposes).
//  - visibility='org':    any org member.
//  - visibility='project': project member when project_id is set, else org.
// preflightAccess then applies the route's viewer floor and blank.form.get
// (visibility-read-permission.ts), so a guest is refused even a public form,
// as GET /forms/:id refuses it.

async function preflightBlankForm(
  asker: AskerContext,
  formId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: blankFormsStub.id,
      organization_id: blankFormsStub.organization_id,
      project_id: blankFormsStub.project_id,
      visibility: blankFormsStub.visibility,
    })
    .from(blankFormsStub)
    .where(eq(blankFormsStub.id, formId))
    .limit(1);

  const form = rows[0];
  if (!form) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, form.organization_id)) {
    return { allowed: false, reason: 'not_found' };
  }

  if (form.visibility === 'public' || form.visibility === 'org') {
    return { allowed: true, reason: 'ok', entity_org_id: form.organization_id };
  }

  // visibility === 'project'
  if (isOrgAdmin(roleIn(asker, form.organization_id))) {
    return { allowed: true, reason: 'ok', entity_org_id: form.organization_id };
  }
  if (form.project_id) {
    const member = await isProjectMember(form.project_id, asker.id);
    if (member) {
      return {
        allowed: true,
        reason: 'ok',
        entity_org_id: form.organization_id,
      };
    }
    return {
      allowed: false,
      reason: 'not_project_member',
      entity_org_id: form.organization_id,
    };
  }
  // 'project' visibility with no project set behaves as org-visible.
  return { allowed: true, reason: 'ok', entity_org_id: form.organization_id };
}

// ---------------------------------------------------------------------------
// bolt.rule
// ---------------------------------------------------------------------------
//
// Bolt automations are org-level infrastructure with no per-rule visibility
// enum: any org member whose role holds bolt.automation.get can read any rule
// in their org (preflightAccess checks the role after this rule). Note the
// org column is org_id (not organization_id).

async function preflightBoltRule(
  asker: AskerContext,
  ruleId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: boltAutomationsStub.id,
      org_id: boltAutomationsStub.org_id,
    })
    .from(boltAutomationsStub)
    .where(eq(boltAutomationsStub.id, ruleId))
    .limit(1);

  const rule = rows[0];
  if (!rule) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, rule.org_id)) {
    return { allowed: false, reason: 'not_found' };
  }
  return { allowed: true, reason: 'ok', entity_org_id: rule.org_id };
}

// ---------------------------------------------------------------------------
// bin.asset
// ---------------------------------------------------------------------------
//
// Mirrors Bin master §9.4:
//  - org-scoped: a different org is not_found (do not leak existence).
//  - visibility='private': owner (created_by) only — no org-admin bypass.
//  - if project_id is set: project member, or org admin/owner.
//  - otherwise (organization): any org member.
// preflightAccess then requires the role to hold bin.asset.get (bin.folder.get
// for a folder), the id bin-api enforces on the same reads.

async function preflightBinAsset(
  asker: AskerContext,
  assetId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: binAssetsStub.id,
      org_id: binAssetsStub.org_id,
      project_id: binAssetsStub.project_id,
      created_by: binAssetsStub.created_by,
      visibility: binAssetsStub.visibility,
    })
    .from(binAssetsStub)
    .where(eq(binAssetsStub.id, assetId))
    .limit(1);

  const asset = rows[0];
  if (!asset) return { allowed: false, reason: 'not_found' };
  // The rule itself lives in @bigbluebam/shared so bin-api enforces exactly
  // the same decision on its own list/read/serve/write paths.
  // The asker acts in the asset's org only with a membership there.
  if (!inOrg(asker, asset.org_id)) return { allowed: false, reason: 'not_found' };
  const viewer = { id: asker.id, org_id: asset.org_id, role: roleIn(asker, asset.org_id) };
  const decision = await evaluateBinAssetAccess(asset, viewer, (projectId) =>
    isProjectMember(projectId, asker.id),
  );
  if (decision.reason === 'not_found') return { allowed: false, reason: 'not_found' };
  return decision.allowed
    ? { allowed: true, reason: 'ok', entity_org_id: asset.org_id }
    : { allowed: false, reason: decision.reason, entity_org_id: asset.org_id };
}

// ---------------------------------------------------------------------------
// bin.folder
// ---------------------------------------------------------------------------
//
// Folders have no per-folder visibility enum (Bin master §9.4: a folder
// inherits the parent folder/project rule). Enforce org match + the same
// project gate as an asset; org admin/owner override on project-scoped folders.

async function preflightBinFolder(
  asker: AskerContext,
  folderId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: binFoldersStub.id,
      org_id: binFoldersStub.org_id,
      project_id: binFoldersStub.project_id,
    })
    .from(binFoldersStub)
    .where(eq(binFoldersStub.id, folderId))
    .limit(1);

  const folder = rows[0];
  if (!folder) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, folder.org_id)) {
    return { allowed: false, reason: 'not_found' };
  }

  if (folder.project_id) {
    if (isOrgAdmin(roleIn(asker, folder.org_id))) {
      return { allowed: true, reason: 'ok', entity_org_id: folder.org_id };
    }
    const member = await isProjectMember(folder.project_id, asker.id);
    if (member) {
      return { allowed: true, reason: 'ok', entity_org_id: folder.org_id };
    }
    return {
      allowed: false,
      reason: 'not_project_member',
      entity_org_id: folder.org_id,
    };
  }

  return { allowed: true, reason: 'ok', entity_org_id: folder.org_id };
}

// ---------------------------------------------------------------------------
// bay.asset
// ---------------------------------------------------------------------------
//
// Bay review assets have no per-asset visibility enum (BAY-3: review layer over
// Bin). Enforce org match + the same project gate as a Bin folder; org
// admin/owner override on project-scoped assets. Annotations/decisions/versions
// inherit this rule through their parent asset. preflightAccess then applies
// the route's viewer floor and bay.asset.get (visibility-read-permission.ts).

async function preflightBayAsset(
  asker: AskerContext,
  assetId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: bayAssetsStub.id,
      org_id: bayAssetsStub.org_id,
      project_id: bayAssetsStub.project_id,
    })
    .from(bayAssetsStub)
    .where(eq(bayAssetsStub.id, assetId))
    .limit(1);

  const asset = rows[0];
  if (!asset) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, asset.org_id)) {
    return { allowed: false, reason: 'not_found' };
  }

  if (asset.project_id) {
    if (isOrgAdmin(roleIn(asker, asset.org_id))) {
      return { allowed: true, reason: 'ok', entity_org_id: asset.org_id };
    }
    const member = await isProjectMember(asset.project_id, asker.id);
    if (member) {
      return { allowed: true, reason: 'ok', entity_org_id: asset.org_id };
    }
    return {
      allowed: false,
      reason: 'not_project_member',
      entity_org_id: asset.org_id,
    };
  }

  return { allowed: true, reason: 'ok', entity_org_id: asset.org_id };
}

// ---------------------------------------------------------------------------
// blip.tracked_app / blip.saved_view
// ---------------------------------------------------------------------------
//
// Blip telemetry (BigBlueBam_Blip_Design_Document.md §2). The tracked_app is
// the gating entity: it has no per-app visibility enum, so org match is the
// entire rule (entries inherit it, the same way Bin assets gate through their
// container rather than registering one entity per object). A saved_view gates
// through its parent tracked_app — joined via tracked_app_id — and is reachable
// iff that parent tracked_app is reachable (the org match on the parent).
// preflightAccess then requires the role to hold blip.app.read (blip.view.read
// for a saved view), the ids blip-api enforces on the same reads.

async function preflightBlipTrackedApp(
  asker: AskerContext,
  trackedAppId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: blipTrackedAppsStub.id,
      org_id: blipTrackedAppsStub.org_id,
    })
    .from(blipTrackedAppsStub)
    .where(eq(blipTrackedAppsStub.id, trackedAppId))
    .limit(1);

  const app = rows[0];
  if (!app) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, app.org_id)) {
    return { allowed: false, reason: 'not_found' };
  }
  return { allowed: true, reason: 'ok', entity_org_id: app.org_id };
}

async function preflightBlipSavedView(
  asker: AskerContext,
  savedViewId: string,
): Promise<PreflightResult> {
  const rows = await db
    .select({
      id: blipSavedViewsStub.id,
      org_id: blipTrackedAppsStub.org_id,
    })
    .from(blipSavedViewsStub)
    .innerJoin(
      blipTrackedAppsStub,
      eq(blipTrackedAppsStub.id, blipSavedViewsStub.tracked_app_id),
    )
    .where(eq(blipSavedViewsStub.id, savedViewId))
    .limit(1);

  const view = rows[0];
  if (!view) return { allowed: false, reason: 'not_found' };
  if (!inOrg(asker, view.org_id)) {
    return { allowed: false, reason: 'not_found' };
  }
  return { allowed: true, reason: 'ok', entity_org_id: view.org_id };
}

// ---------------------------------------------------------------------------
// bench.dashboard
// ---------------------------------------------------------------------------
//
// The Bench dashboard rule (@bigbluebam/shared bench-dashboard-visibility.ts,
// the one bench-api applies to every dashboard, widget and scheduled-report
// read): a Private dashboard is readable by its creator, org owners and
// admins, and SuperUsers; Project and Organization dashboards by everyone
// in the org. bench-api's dashboard reads carry no requireCan, so there is
// no read gate after this rule.

async function preflightBenchDashboard(
  asker: AskerContext,
  dashboardId: string,
): Promise<PreflightResult> {
  if (!UUID_RE.test(dashboardId)) return { allowed: false, reason: 'not_found' };
  const rows = await db
    .select({
      id: benchDashboardsStub.id,
      organization_id: benchDashboardsStub.organization_id,
      visibility: benchDashboardsStub.visibility,
      created_by: benchDashboardsStub.created_by,
    })
    .from(benchDashboardsStub)
    .where(eq(benchDashboardsStub.id, dashboardId))
    .limit(1);
  const dashboard = rows[0];
  if (!dashboard || !inOrg(asker, dashboard.organization_id)) {
    return { allowed: false, reason: 'not_found' };
  }
  const orgId = dashboard.organization_id;
  const viewer = { userId: asker.id, role: roleIn(asker, orgId), isSuperuser: asker.is_superuser };
  return mayReadDashboard(viewer, dashboard)
    ? { allowed: true, reason: 'ok', entity_org_id: orgId }
    : { allowed: false, reason: 'bench_private_not_owner', entity_org_id: orgId };
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/**
 * Decide whether `askerUserId` is allowed to see `(entityType, entityId)`.
 *
 * Never throws on "not found" or "forbidden" - those are represented in the
 * returned PreflightResult. Throws only for unexpected infra failures (db
 * down, stub column drift, etc.) that the caller should treat as a 5xx.
 *
 * RLS note: the Bam role may have BYPASSRLS off (BBB_RLS_ENFORCE=1), in
 * which case peer-app SELECTs still work because our stubs carry no
 * org-scoped policies of their own; we enforce the org match in-code.
 * The `app.current_org_id` GUC is left at whatever the caller's request
 * pipeline set it to. If the caller's org differs from the asker's org
 * (e.g. a SuperUser preflighting on behalf of a user in a different org),
 * the preflight logic still enforces that the asker holds a membership in
 * the entity's org (organization_memberships, never the asker's home org
 * in users.org_id), so RLS is not load-bearing for correctness here.
 *
 * Pass `opts.scopeOrgId` (the request's active org) from every caller that
 * answers for a request, so the answer never reaches past the org the
 * session or API key is acting in. See PreflightOptions.
 */
/**
 * Whether `askerUserId` may act in `orgId` at all: a member of it (or a
 * SuperUser), and, for a service account, one whose creator is still a
 * member or above there. bolt-api asks this before delivering any event,
 * including events that name no entity (POST /internal/visibility/can-access
 * with entity_type 'org').
 */
export async function askerCanActInOrg(askerUserId: string, orgId: string): Promise<boolean> {
  const asker = await loadAsker(askerUserId, { scopeOrgId: orgId });
  return asker !== null && inOrg(asker, orgId);
}

/**
 * Whether `askerUserId` is an admin or owner of `orgId` (or a SuperUser).
 * bolt-api asks this (entity_type 'org.admin') for events about particular
 * people, such as proposals and approval requests, which go only to those
 * people and to org admins.
 */
export async function askerIsOrgAdmin(askerUserId: string, orgId: string): Promise<boolean> {
  const asker = await loadAsker(askerUserId, { scopeOrgId: orgId });
  if (!asker || !inOrg(asker, orgId)) return false;
  return asker.is_superuser || isOrgAdmin(roleIn(asker, orgId));
}

/**
 * Whether `askerUserId` may act in `orgId` and passes `gate` there: the read
 * gate an app's REST read enforces (visibility-read-permission.ts), checked
 * the same way applyReadGate checks it after an entity's own rule. bolt-api
 * asks this (entity_type 'org.read_gate') for events that name no entity of
 * their own, so an event reaches only users the matching REST read serves.
 * A SuperUser passes, as in applyReadGate.
 */
export async function askerPassesOrgReadGate(
  askerUserId: string,
  orgId: string,
  gate: EntityReadGate,
): Promise<boolean> {
  const asker = await loadAsker(askerUserId, { scopeOrgId: orgId });
  if (!asker || !inOrg(asker, orgId)) return false;
  if (asker.is_superuser) return true;
  return askerPassesReadGate(asker.id, orgId, asker.org_roles.get(orgId), gate);
}

type ReadGateCheck = (
  orgId: string,
  role: string | undefined,
  gate: EntityReadGate,
) => Promise<boolean>;

/**
 * The whole can_access decision for one entity, given a loaded asker. Both
 * preflightAccess and loadAskerVisibility go through here, so a batch check
 * can never answer differently from a single one.
 */
async function decideForAsker(
  asker: AskerContext,
  entityType: string,
  entityId: string,
  passesReadGate: ReadGateCheck,
): Promise<PreflightResult> {
  const result = await preflightEntity(asker, entityType, entityId);
  return applyReadGate(asker, entityType, result, passesReadGate);
}

async function applyReadGate(
  asker: AskerContext,
  entityType: string,
  result: PreflightResult,
  passesReadGate: ReadGateCheck,
): Promise<PreflightResult> {
  // The entity's visibility rule allows it; the asker must also pass the gate
  // the entity's REST read route enforces (visibility-read-permission.ts),
  // so can_access never allows what that route refuses.
  const gate = ENTITY_READ_GATE[entityType];
  if (result.allowed && gate && !asker.is_superuser) {
    const orgId = result.entity_org_id ?? asker.label_org_id;
    const role = asker.org_roles.get(orgId);
    if (!(await passesReadGate(orgId, role, gate))) {
      return { allowed: false, reason: 'role_lacks_read_permission', entity_org_id: orgId };
    }
  }
  return result;
}

export async function preflightAccess(
  askerUserId: string,
  entityType: string,
  entityId: string,
  opts: PreflightOptions = {},
): Promise<PreflightResult> {
  const asker = await loadAsker(askerUserId, opts);
  if (!asker) return { allowed: false, reason: 'not_found' };
  return decideForAsker(asker, entityType, entityId, (orgId, role, gate) =>
    askerPassesReadGate(asker.id, orgId, role, gate),
  );
}

export interface VisibilityItem {
  entity_type: string;
  entity_id: string;
}

/**
 * One asker's can_access view of one org, loaded once and reused for many
 * entities. Aggregators that build an answer from many rows (expertise,
 * for one) use it to keep every row the asker cannot see out of the answer,
 * with the same decision preflightAccess gives for each row.
 */
export interface AskerVisibility {
  asker_user_id: string;
  /**
   * SuperUsers read Bam projects org-wide without a project membership
   * (the rule task-phrase-count.service.ts and the Bam routes apply).
   */
  is_superuser: boolean;
  /** preflightAccess for each item, in input order. A failed check is a denial. */
  checkMany(items: ReadonlyArray<VisibilityItem>): Promise<PreflightResult[]>;
}

/** Types checkMany looks up in bulk: a fixed number of queries per type. */
const BULK_ENTITY_TYPES = new Set(['bond.deal', 'bond.contact', 'brief.document', 'beacon.entry']);
/** Ids per bulk query (ANY(...) array size). */
const BULK_CHUNK = 500;
/** Single checks in flight at once for the other types, well under the pool size. */
const SINGLE_CHECK_CONCURRENCY = 4;

/** Project ids the asker is a member of, among `projectIds` (one query). */
async function memberProjectIds(askerId: string, projectIds: string[]): Promise<Set<string>> {
  if (projectIds.length === 0) return new Set();
  const rows = await db
    .select({ project_id: projectMemberships.project_id })
    .from(projectMemberships)
    .where(
      and(
        eq(projectMemberships.user_id, askerId),
        inArray(projectMemberships.project_id, projectIds),
      ),
    );
  return new Set(rows.map((r) => r.project_id));
}

function distinctProjectIds(rows: Iterable<{ project_id: string | null }>): string[] {
  const out = new Set<string>();
  for (const r of rows) if (r.project_id) out.add(r.project_id);
  return [...out];
}

/**
 * The entity decision (before the read gate) for many ids of one bulk
 * type, with a fixed number of queries: bond 1, beacon 2, brief 3. Each
 * row goes through the same decide* function the single check uses.
 */
async function bulkPreflightEntities(
  asker: AskerContext,
  entityType: string,
  ids: string[],
): Promise<Map<string, PreflightResult>> {
  const out = new Map<string, PreflightResult>();
  if (entityType === 'bond.deal' || entityType === 'bond.contact') {
    const table = entityType === 'bond.deal' ? bondDealsStub : bondContactsStub;
    const rows = await db
      .select({
        id: table.id,
        organization_id: table.organization_id,
        owner_id: table.owner_id,
        deleted_at: table.deleted_at,
      })
      .from(table)
      .where(inArray(table.id, ids));
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of ids) out.set(id, decideBondOwned(asker, byId.get(id)));
    return out;
  }
  if (entityType === 'brief.document') {
    const docs = await db
      .select({
        id: briefDocumentsStub.id,
        org_id: briefDocumentsStub.org_id,
        project_id: briefDocumentsStub.project_id,
        created_by: briefDocumentsStub.created_by,
        visibility: briefDocumentsStub.visibility,
      })
      .from(briefDocumentsStub)
      .where(inArray(briefDocumentsStub.id, ids));
    const docIds = docs.map((d) => d.id);
    const collabRows =
      docIds.length > 0
        ? await db
            .select({ document_id: briefCollaboratorsStub.document_id })
            .from(briefCollaboratorsStub)
            .where(
              and(
                eq(briefCollaboratorsStub.user_id, asker.id),
                inArray(briefCollaboratorsStub.document_id, docIds),
              ),
            )
        : [];
    const collaborating = new Set(collabRows.map((r) => r.document_id));
    const members = await memberProjectIds(asker.id, distinctProjectIds(docs));
    const lookups: AskerLinkLookups = {
      isCollaborator: async (id) => collaborating.has(id),
      isProjectMember: async (projectId) => members.has(projectId),
    };
    const byId = new Map(docs.map((d) => [d.id, d]));
    for (const id of ids) out.set(id, await decideBriefDocument(asker, byId.get(id), lookups));
    return out;
  }
  if (entityType === 'beacon.entry') {
    const entries = await db
      .select({
        id: beaconEntriesStub.id,
        organization_id: beaconEntriesStub.organization_id,
        project_id: beaconEntriesStub.project_id,
        created_by: beaconEntriesStub.created_by,
        owned_by: beaconEntriesStub.owned_by,
        visibility: beaconEntriesStub.visibility,
      })
      .from(beaconEntriesStub)
      .where(inArray(beaconEntriesStub.id, ids));
    const members = await memberProjectIds(asker.id, distinctProjectIds(entries));
    const lookups: AskerLinkLookups = {
      isCollaborator: async () => false,
      isProjectMember: async (projectId) => members.has(projectId),
    };
    const byId = new Map(entries.map((e) => [e.id, e]));
    for (const id of ids) out.set(id, await decideBeaconEntry(asker, byId.get(id), lookups));
    return out;
  }
  throw new Error(`no bulk lookup for ${entityType}`);
}

/**
 * Load `askerUserId`'s visibility in `orgId`. Null when the asker cannot act
 * in that org (no membership and not a SuperUser, or a service account whose
 * creator lost standing there): such an asker sees nothing.
 */
export async function loadAskerVisibility(
  askerUserId: string,
  orgId: string,
): Promise<AskerVisibility | null> {
  const asker = await loadAsker(askerUserId, { scopeOrgId: orgId });
  if (!asker || !inOrg(asker, orgId)) return null;

  // The read gate depends only on (org, role, gate), so resolve each once.
  const gateCache = new Map<string, Promise<boolean>>();
  const passesReadGate: ReadGateCheck = (gateOrgId, role, gate) => {
    const key = `${gateOrgId}|${role ?? ''}|${gate.permission}|${gate.viewerFloor}`;
    let pending = gateCache.get(key);
    if (!pending) {
      pending = askerPassesReadGate(asker.id, gateOrgId, role, gate);
      gateCache.set(key, pending);
    }
    return pending;
  };

  return {
    asker_user_id: asker.id,
    is_superuser: asker.is_superuser,
    async checkMany(items) {
      const denied: PreflightResult = { allowed: false, reason: 'not_found' };
      const out: PreflightResult[] = items.map(() => denied);

      // Group by type, keeping each item's position.
      type Positioned = { index: number; item: VisibilityItem };
      const byType = new Map<string, Positioned[]>();
      items.forEach((item, index) => {
        const list = byType.get(item.entity_type);
        if (list) list.push({ index, item });
        else byType.set(item.entity_type, [{ index, item }]);
      });

      // Bulk types: one type at a time, one chunk at a time, so this holds
      // at most one connection.
      const singles: Positioned[] = [];
      for (const [entityType, positioned] of byType) {
        if (!BULK_ENTITY_TYPES.has(entityType)) {
          singles.push(...positioned);
          continue;
        }
        const ids = [...new Set(positioned.map((p) => p.item.entity_id))];
        for (let c = 0; c < ids.length; c += BULK_CHUNK) {
          const chunk = ids.slice(c, c + BULK_CHUNK);
          let decided: Map<string, PreflightResult>;
          try {
            decided = await bulkPreflightEntities(asker, entityType, chunk);
          } catch {
            continue; // a failed lookup leaves these items denied
          }
          for (const p of positioned) {
            const entity = decided.get(p.item.entity_id);
            if (!entity) continue;
            try {
              out[p.index] = await applyReadGate(asker, entityType, entity, passesReadGate);
            } catch {
              out[p.index] = denied;
            }
          }
        }
      }

      // Other types: the single check, a few at a time.
      for (let s = 0; s < singles.length; s += SINGLE_CHECK_CONCURRENCY) {
        const slice = singles.slice(s, s + SINGLE_CHECK_CONCURRENCY);
        await Promise.all(
          slice.map(async (p) => {
            out[p.index] = await decideForAsker(
              asker,
              p.item.entity_type,
              p.item.entity_id,
              passesReadGate,
            ).catch((): PreflightResult => denied);
          }),
        );
      }
      return out;
    },
  };
}

async function preflightEntity(
  asker: AskerContext,
  entityType: string,
  entityId: string,
): Promise<PreflightResult> {
  switch (entityType) {
    case 'bam.task':
      return preflightBamTask(asker, entityId);
    case 'bam.project':
      return preflightBamProject(asker, entityId);
    case 'bam.sprint':
      return preflightBamSprint(asker, entityId);
    case 'helpdesk.ticket':
      return preflightHelpdeskTicket(asker, entityId);
    case 'bond.deal':
      return preflightBondDeal(asker, entityId);
    case 'bond.contact':
      return preflightBondContact(asker, entityId);
    case 'bond.company':
      return preflightBondCompany(asker, entityId);
    case 'brief.document':
      return preflightBriefDocument(asker, entityId);
    case 'beacon.entry':
      return preflightBeaconEntry(asker, entityId);
    case 'blueprint.diagram':
      return preflightBlueprintDiagram(asker, entityId);
    case 'blueprint.node':
      return preflightBlueprintNode(asker, entityId);
    // Banter Feed entity-type registration (banter-feed-design-document.md §16)
    case 'banter.message':
      return preflightBanterMessage(asker, entityId);
    case 'banter.channel':
      return preflightBanterChannel(asker, entityId);
    case 'bearing.goal':
      return preflightBearingGoal(asker, entityId);
    case 'bearing.kr':
      return preflightBearingKr(asker, entityId);
    case 'board.board':
      return preflightBoardBoard(asker, entityId);
    case 'book.event':
      return preflightBookEvent(asker, entityId);
    case 'bill.invoice':
      return preflightBillInvoice(asker, entityId);
    case 'blank.form':
      return preflightBlankForm(asker, entityId);
    case 'bolt.rule':
      return preflightBoltRule(asker, entityId);
    case 'bay.asset':
      return preflightBayAsset(asker, entityId);
    case 'bin.asset':
      return preflightBinAsset(asker, entityId);
    case 'bin.folder':
      return preflightBinFolder(asker, entityId);
    // Blip telemetry entity-type registration (BigBlueBam_Blip_Design_Document.md §2)
    case 'blip.tracked_app':
      return preflightBlipTrackedApp(asker, entityId);
    case 'blip.saved_view':
      return preflightBlipSavedView(asker, entityId);
    case 'bench.dashboard':
      return preflightBenchDashboard(asker, entityId);
    case 'helpdesk.user':
      return preflightHelpdeskUser(asker, entityId);
    default:
      return { allowed: false, reason: 'unsupported_entity_type' };
  }
}

// ---------------------------------------------------------------------------
// Exports for testing only
// ---------------------------------------------------------------------------
// These are not part of the public surface but are useful to unit-test the
// individual branches without going through the dispatch table.

export const __test__ = {
  loadAsker,
  isOrgAdmin,
  isProjectMember,
  getUserProjectIds,
  preflightBamProject,
  preflightBamTask,
  preflightBamSprint,
  preflightHelpdeskTicket,
  preflightBondDeal,
  preflightBondContact,
  preflightBondCompany,
  preflightBriefDocument,
  preflightBeaconEntry,
  preflightBlueprintDiagram,
  preflightBlueprintNode,
  preflightBanterChannel,
  preflightBanterMessage,
  preflightBearingGoal,
  preflightBearingKr,
  preflightBoardBoard,
  preflightBookEvent,
  preflightBillInvoice,
  preflightBlankForm,
  preflightBoltRule,
  preflightBinAsset,
  preflightBinFolder,
  preflightBlipTrackedApp,
  preflightBlipSavedView,
  preflightBenchDashboard,
  preflightHelpdeskUser,
};
