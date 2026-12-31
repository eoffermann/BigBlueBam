/**
 * Internal service-to-service routes (D-12).
 *
 *   POST /v1/internal/can-read — cross-app read preflight for the Bureau
 *   summon system. bureau-api's cross-app-access.service.ts POSTs
 *   { user_id, org_id, target_url } with X-Internal-Service-Secret before
 *   navigating a summon recipient toward a Board canvas; we answer
 *   { allowed, can_share } so recipients without access are quietly
 *   filtered (§10 step 3) and the §4.4 grant dialog knows whether the
 *   summoner can share.
 *
 * The decision is the one GET /boards/:id makes: an org viewer or higher
 * in every enforcement mode, whose role holds board.board.get (the read
 * permission the REST route and the scene
 * WebSocket enforce), then the shared Board access rule in
 * lib/board-access.ts (private = creator + collaborators, project = project
 * members or collaborators, organization = whole org; org admins/owners and
 * superusers always pass).
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { isOrgMember } from '@bigbluebam/db-stubs';
import { checkPermission } from '@bigbluebam/permissions';
import { membershipOrgRole } from '@bigbluebam/shared';
import { db } from '../db/index.js';
import { resolverConfig } from '../plugins/permissions.js';
import {
  accountGroupMemberships,
  boards,
  permissionGroups,
  users,
} from '../db/schema/index.js';
import { env } from '../env.js';
import { computeBoardAccess, roleLevel } from '../lib/board-access.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

async function requireInternalSecret(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const configured = env.INTERNAL_SERVICE_SECRET;
  if (!configured) {
    // Fail closed: with no secret configured no caller can authenticate.
    // The boot check reports the missing key (internal_addresses readiness).
    return reply.status(503).send({
      error: {
        code: 'INTERNAL_AUTH_UNCONFIGURED',
        message: 'Internal service secret is not configured on this Board API instance',
        details: [],
        request_id: request.id,
      },
    });
  }
  const header =
    request.headers['x-internal-service-secret'] ??
    request.headers['x-internal-secret'];
  const provided = Array.isArray(header) ? header[0] : header;
  if (!provided || !timingSafeStringEqual(provided, configured)) {
    return reply.status(401).send({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Invalid or missing internal service secret',
        details: [],
        request_id: request.id,
      },
    });
  }
}

const canReadBody = z.object({
  user_id: z.string().uuid(),
  org_id: z.string().uuid(),
  target_url: z.string().min(1),
});

/** Extract the board id from a canonical Board URL (/board/:id[...]). */
function parseBoardIdFromUrl(targetUrl: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(targetUrl, 'http://placeholder').pathname;
  } catch {
    return null;
  }
  const m = pathname.match(/^\/board\/([^/]+)/);
  if (!m || !m[1]) return null;
  return UUID_REGEX.test(m[1]) ? m[1] : null;
}

export default async function internalRoutes(fastify: FastifyInstance) {
  fastify.post(
    '/internal/can-read',
    { preHandler: [requireInternalSecret] },
    async (request, reply) => {
      const body = canReadBody.parse(request.body);

      const deny = (reason: string) =>
        reply.send({ allowed: false, can_share: false, reason });

      const boardId = parseBoardIdFromUrl(body.target_url);
      if (!boardId) {
        // Not a specific canvas (list/template pages) — nothing to protect.
        return reply.send({ allowed: true, can_share: false, reason: 'no_resource' });
      }

      const [user] = await db
        .select({
          id: users.id,
          org_id: users.org_id,
          is_active: users.is_active,
          is_superuser: users.is_superuser,
        })
        .from(users)
        .where(eq(users.id, body.user_id))
        .limit(1);
      if (!user || !user.is_active) return deny('user_not_found');

      const [board] = await db
        .select({
          id: boards.id,
          organization_id: boards.organization_id,
          project_id: boards.project_id,
          visibility: boards.visibility,
          created_by: boards.created_by,
        })
        .from(boards)
        .where(eq(boards.id, boardId))
        .limit(1);
      if (!board) return deny('not_found');
      if (board.organization_id !== body.org_id) return deny('cross_org');

      if (user.is_superuser) {
        return reply.send({ allowed: true, can_share: true, reason: 'superuser' });
      }

      // The user must still be a member of the org (by membership;
      // users.org_id is only the home org). A member removed since the
      // summon was planned is refused.
      if (!(await isOrgMember(db, user.id, body.org_id))) return deny('not_org_member');

      // Org role for THIS org via the permission-group bridge, read as the
      // auth plugin reads it: a custom group is member, no org-scope group
      // row is guest.
      const [roleRow] = await db
        .select({ legacy_role: permissionGroups.legacy_role })
        .from(accountGroupMemberships)
        .innerJoin(
          permissionGroups,
          eq(permissionGroups.id, accountGroupMemberships.group_id),
        )
        .where(
          and(
            eq(accountGroupMemberships.user_id, user.id),
            eq(accountGroupMemberships.scope_type, 'org'),
            eq(accountGroupMemberships.scope_id, body.org_id),
          ),
        )
        .limit(1);
      const role = membershipOrgRole(roleRow !== undefined, roleRow?.legacy_role);

      // The gate GET /boards/:id enforces, or the summon would land on a
      // 403: an org viewer or higher in every enforcement mode
      // (requireOrgRole('viewer')), and the read permission
      // (requireCan('board.board.get')). The built-in Guest group holds no
      // Board id.
      const permission = await checkPermission(resolverConfig(), {
        user_id: user.id,
        org_id: body.org_id,
        permission_id: 'board.board.get',
        route_path: '/internal/can-read',
        source: 'board-api',
        min_role: 'viewer',
        role,
      });
      if (permission === 'deny') return deny('permission_denied');
      if (permission === 'unavailable') return deny('permission_check_unavailable');

      // Same rule as the REST guards and the scene WebSocket
      // (lib/board-access.ts). The cross_org check above already pinned the
      // board to the org the summon is happening in.
      const access = await computeBoardAccess(board, {
        id: user.id,
        org_id: body.org_id,
        role,
        is_superuser: false,
      });
      if (access.canView) {
        // Share rights drive the §4.4 grant-and-summon dialog: creator and
        // org admins/owners can add collaborators.
        const canShare = board.created_by === user.id || roleLevel(role) >= roleLevel('admin');
        return reply.send({ allowed: true, can_share: canShare });
      }

      return deny('no_access');
    },
  );
}
