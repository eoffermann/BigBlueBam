import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { briefCollaborators, projectMemberships } from '../db/schema/index.js';

// ---------------------------------------------------------------------------
// The one Brief document access rule.
//
// Used by the REST guards (middleware/authorize.ts), the Yjs WebSocket
// (ws/auth.ts) and the internal can-read preflight (routes/internal.routes.ts)
// so the three can never disagree about who may view or edit a document.
//
//   canEdit: SuperUser, org admin/owner, the creator, or a collaborator whose
//            permission is 'edit'. Nothing else grants edit: visibility
//            ('organization' / 'project') only grants viewing.
//   canView: SuperUser, the creator, any collaborator, any org member on an
//            'organization' document, and project members on a 'project'
//            document.
//
// The caller is responsible for the org check on cross-org lookups only in
// the sense that a document from another org returns no access here unless
// the caller is a SuperUser.
// ---------------------------------------------------------------------------

const ROLE_HIERARCHY = ['viewer', 'member', 'admin', 'owner'] as const;

export function roleLevel(role: string): number {
  const idx = ROLE_HIERARCHY.indexOf(role as (typeof ROLE_HIERARCHY)[number]);
  return idx >= 0 ? idx : -1;
}

export function isOrgAdminRole(role: string): boolean {
  return roleLevel(role) >= roleLevel('admin');
}

export interface DocumentAccessSubject {
  id: string;
  org_id: string;
  role: string;
  is_superuser: boolean;
}

export interface DocumentAccessTarget {
  id: string;
  org_id: string;
  project_id: string | null;
  visibility: string;
  created_by: string;
}

export interface DocumentAccess {
  canView: boolean;
  canEdit: boolean;
  /** May manage sharing without a collaborator row (creator or org admin). */
  isOwnerOrAdmin: boolean;
}

const NO_ACCESS: DocumentAccess = { canView: false, canEdit: false, isOwnerOrAdmin: false };

export async function computeDocumentAccess(
  doc: DocumentAccessTarget,
  user: DocumentAccessSubject,
): Promise<DocumentAccess> {
  if (user.is_superuser) return { canView: true, canEdit: true, isOwnerOrAdmin: true };
  if (doc.org_id !== user.org_id) return NO_ACCESS;

  const isCreator = doc.created_by === user.id;
  const isAdmin = isOrgAdminRole(user.role);
  if (isCreator) return { canView: true, canEdit: true, isOwnerOrAdmin: true };

  // Explicit collaborator rows are checked before visibility, so a 'view'
  // grant stays read-only even on an organization-wide document.
  const [collab] = await db
    .select({ permission: briefCollaborators.permission })
    .from(briefCollaborators)
    .where(
      and(
        eq(briefCollaborators.document_id, doc.id),
        eq(briefCollaborators.user_id, user.id),
      ),
    )
    .limit(1);

  if (collab) {
    return { canView: true, canEdit: isAdmin || collab.permission === 'edit', isOwnerOrAdmin: isAdmin };
  }

  // Org admins and owners can edit any document in their org (REST rule,
  // docs/apps/brief/help.md). Viewing still follows visibility below.
  let canView = false;
  if (doc.visibility === 'organization') {
    canView = true;
  } else if (doc.visibility === 'project' && doc.project_id) {
    const [membership] = await db
      .select({ id: projectMemberships.id })
      .from(projectMemberships)
      .where(
        and(
          eq(projectMemberships.project_id, doc.project_id),
          eq(projectMemberships.user_id, user.id),
        ),
      )
      .limit(1);
    canView = !!membership;
  }

  return { canView, canEdit: isAdmin, isOwnerOrAdmin: isAdmin };
}
