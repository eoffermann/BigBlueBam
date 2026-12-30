// Mirrors the API's archive rule (blueprint-api diagrams.routes.ts): the
// member role or higher and the diagram's creator, or an org admin or owner,
// or a SuperUser. Used only to hide controls the API would refuse; the API
// is the authority.

const ROLE_RANK: Record<string, number> = { guest: 0, viewer: 1, member: 2, admin: 3, owner: 4 };

interface RoleSubject {
  id: string;
  role?: string | null;
  is_superuser?: boolean | null;
}

export function isOrgAdminOrOwner(user: RoleSubject | null | undefined): boolean {
  if (!user) return false;
  if (user.is_superuser === true) return true;
  return (ROLE_RANK[user.role ?? ''] ?? -1) >= ROLE_RANK.admin!;
}

/** The API's create rule: the member role or higher, or a SuperUser. */
export function canCreateDiagram(user: RoleSubject | null | undefined): boolean {
  if (!user) return false;
  if (user.is_superuser === true) return true;
  return (ROLE_RANK[user.role ?? ''] ?? -1) >= ROLE_RANK.member!;
}

export function canArchiveDiagram(
  user: RoleSubject | null | undefined,
  diagram: { created_by: string | null } | null | undefined,
): boolean {
  if (!user || !diagram) return false;
  if (isOrgAdminOrOwner(user)) return true;
  const isMemberOrAbove = (ROLE_RANK[user.role ?? ''] ?? -1) >= ROLE_RANK.member!;
  return isMemberOrAbove && diagram.created_by === user.id;
}
