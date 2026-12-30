// Explicit org-role gates for admin-only and destructive routes.
//
// requireCan only blocks when BBB_PERMISSIONS_ENFORCE is 'on', and
// requireScope only looks at an API key's scope (a browser session has none).
// Neither decides by itself that a route belongs to org admins. Routes that
// do pair requireCan with one of these gates, so the rule holds in every
// enforcement mode.
//
// The role is the caller's role in the active org, as each service's auth
// plugin resolves it into request.user.role (owner, admin, member, viewer,
// guest). A platform SuperUser passes every role gate. An unknown role string
// passes none.

import type { FastifyReply, FastifyRequest } from 'fastify';

export const ORG_ROLES = ['guest', 'viewer', 'member', 'admin', 'owner'] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

/** Rank of an org role, or -1 for anything that is not one. */
export function orgRoleRank(role: string | null | undefined): number {
  if (typeof role !== 'string') return -1;
  return (ORG_ROLES as readonly string[]).indexOf(role);
}

/** The slice of request.user these helpers read. */
export interface OrgRoleSubject {
  role?: string | null;
  is_superuser?: boolean | null;
}

/** True when the caller holds at least `minRole` in the active org, or is a SuperUser. */
export function hasOrgRole(user: OrgRoleSubject | null | undefined, minRole: OrgRole): boolean {
  if (!user) return false;
  if (user.is_superuser === true) return true;
  const have = orgRoleRank(user.role);
  return have >= 0 && have >= orgRoleRank(minRole);
}

/** True for an org admin or owner, or a SuperUser. */
export function isOrgAdminOrOwner(user: OrgRoleSubject | null | undefined): boolean {
  return hasOrgRole(user, 'admin');
}

const ROLE_LABEL: Record<OrgRole, string> = {
  guest: 'an org guest or higher',
  viewer: 'an org viewer or higher',
  member: 'an org member or higher',
  admin: 'an org admin or owner',
  owner: 'the org owner',
};

/** The 403 body sent when the caller's org role is too low. */
export function orgRoleRequiredBody(minRole: OrgRole, requestId: string) {
  return {
    error: {
      code: 'FORBIDDEN',
      message: `This action requires ${ROLE_LABEL[minRole]}`,
      details: [{ required_role: minRole }],
      request_id: requestId,
    },
  };
}

/**
 * Fastify preHandler: 401 without a user, 403 unless the caller holds at
 * least `minRole` in the active org (SuperUsers always pass). Put it next to
 * requireCan on every admin-only or destructive route.
 */
export function requireOrgRole(minRole: OrgRole) {
  return async function checkOrgRole(request: FastifyRequest, reply: FastifyReply) {
    const user = (request as unknown as { user?: OrgRoleSubject | null }).user;
    if (!user) {
      return reply.status(401).send({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
          details: [],
          request_id: request.id,
        },
      });
    }
    if (!hasOrgRole(user, minRole)) {
      return reply.status(403).send(orgRoleRequiredBody(minRole, request.id));
    }
  };
}
