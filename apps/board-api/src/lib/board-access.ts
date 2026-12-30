import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { boardCollaborators, projectMembers } from '../db/schema/index.js';

// ---------------------------------------------------------------------------
// The one Board access rule.
//
// Used by the REST guards (middleware/authorize.ts) and the scene WebSocket
// (ws/handler.ts), so the two cannot disagree about who may view or edit a
// board.
//
//   canEdit:        SuperUser, the creator, org admin/owner, or a
//                   collaborator whose permission is 'edit'. Visibility
//                   ('organization' / 'project') grants viewing only.
//   canEditLocked:  who may still edit while the board is locked: SuperUser,
//                   the creator, org admin/owner.
//   canView:        the above, any collaborator, any org member on an
//                   'organization' board, project members on a 'project'
//                   board.
//
// Explicit collaborator rows are checked before visibility, so a 'view'
// grant stays read-only on an organization board. The lock itself is applied
// by the caller (it can change between join and write).
// ---------------------------------------------------------------------------

const ROLE_HIERARCHY = ['viewer', 'member', 'admin', 'owner'] as const;

export function roleLevel(role: string): number {
  const idx = ROLE_HIERARCHY.indexOf(role as (typeof ROLE_HIERARCHY)[number]);
  return idx >= 0 ? idx : -1;
}

export interface BoardAccessSubject {
  id: string;
  org_id: string;
  role: string;
  is_superuser: boolean;
}

export interface BoardAccessTarget {
  id: string;
  organization_id: string;
  project_id: string | null;
  visibility: string;
  created_by: string;
}

export interface BoardAccess {
  canView: boolean;
  canEdit: boolean;
  canEditLocked: boolean;
}

const NO_ACCESS: BoardAccess = { canView: false, canEdit: false, canEditLocked: false };
const FULL_ACCESS: BoardAccess = { canView: true, canEdit: true, canEditLocked: true };

export async function computeBoardAccess(
  board: BoardAccessTarget,
  user: BoardAccessSubject,
): Promise<BoardAccess> {
  if (user.is_superuser) return FULL_ACCESS;
  if (board.organization_id !== user.org_id) return NO_ACCESS;

  if (board.created_by === user.id || roleLevel(user.role) >= roleLevel('admin')) {
    return FULL_ACCESS;
  }

  const [collab] = await db
    .select({ permission: boardCollaborators.permission })
    .from(boardCollaborators)
    .where(
      and(
        eq(boardCollaborators.board_id, board.id),
        eq(boardCollaborators.user_id, user.id),
      ),
    )
    .limit(1);

  if (collab) {
    return { canView: true, canEdit: collab.permission === 'edit', canEditLocked: false };
  }

  if (board.visibility === 'organization') {
    return { canView: true, canEdit: false, canEditLocked: false };
  }

  if (board.visibility === 'project' && board.project_id) {
    const [membership] = await db
      .select({ id: projectMembers.id })
      .from(projectMembers)
      .where(
        and(
          eq(projectMembers.project_id, board.project_id),
          eq(projectMembers.user_id, user.id),
        ),
      )
      .limit(1);
    if (membership) return { canView: true, canEdit: false, canEditLocked: false };
  }

  return NO_ACCESS;
}
