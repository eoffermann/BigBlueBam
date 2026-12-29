import type { FastifyRequest, FastifyReply } from 'fastify';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { beaconEntries, users, projects } from '../db/schema/index.js';
import { beaconRefCondition, resolveBeaconAccess } from '../lib/beacon-access.js';

/**
 * Beacon-specific ownership / edit guard.
 *
 * For routes that accept :id param, loads the beacon and checks the edit
 * rules in lib/beacon-access.ts:
 *   - SuperUser: always allowed
 *   - Admin / Owner (org role): allowed on any beacon in their org
 *   - Member: allowed only if they own the beacon (owned_by or created_by)
 *   - Project-scoped beacons additionally need owner/creator or project
 *     membership.
 *
 * Attaches `request.beacon` for downstream handlers so the route doesn't
 * need to re-query.
 */

declare module 'fastify' {
  interface FastifyRequest {
    beacon?: {
      id: string;
      organization_id: string;
      project_id: string | null;
      owned_by: string;
      created_by: string;
      status: string;
      [key: string]: unknown;
    };
  }
}

function notFound(request: FastifyRequest, reply: FastifyReply) {
  return reply.status(404).send({
    error: {
      code: 'NOT_FOUND',
      message: 'Beacon not found',
      details: [],
      request_id: request.id,
    },
  });
}

function accessActor(user: NonNullable<FastifyRequest['user']>) {
  return {
    userId: user.id,
    orgId: user.org_id,
    role: user.role,
    isSuperuser: user.is_superuser === true,
  };
}

export function requireBeaconEditAccess() {
  return async function checkBeaconEditAccess(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user) {
      return reply.status(401).send({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
          details: [],
          request_id: request.id,
        },
      });
    }

    const { id } = request.params as { id: string };
    if (!id) {
      return reply.status(400).send({
        error: {
          code: 'BAD_REQUEST',
          message: 'Beacon id is required',
          details: [],
          request_id: request.id,
        },
      });
    }

    const [beacon] = await db
      .select()
      .from(beaconEntries)
      .where(eq(beaconEntries.id, id))
      .limit(1);

    if (!beacon) return notFound(request, reply);

    const access = await resolveBeaconAccess(beacon, accessActor(request.user));

    // Ensure beacon belongs to user's org
    if (!access.inOrg) return notFound(request, reply);

    // Attach to request for downstream
    (request as any).beacon = beacon;

    // Project-scoped beacons require owner/creator or project membership
    if (!access.passesProjectGate) return notFound(request, reply);

    if (access.canEdit) return;

    return reply.status(403).send({
      error: {
        code: 'FORBIDDEN',
        message: 'You do not have permission to modify this beacon',
        details: [],
        request_id: request.id,
      },
    });
  };
}

/**
 * Read-access guard: loads beacon and ensures user can see it.
 * Members can read anything in their org (respecting visibility).
 * Accepts a UUID or a slug; a slug always resolves inside the caller's org.
 * Attaches beacon to request.
 */
export function requireBeaconReadAccess() {
  return async function checkBeaconReadAccess(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user) {
      return reply.status(401).send({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
          details: [],
          request_id: request.id,
        },
      });
    }

    const { id } = request.params as { id: string };
    if (!id) {
      return reply.status(400).send({
        error: {
          code: 'BAD_REQUEST',
          message: 'Beacon id is required',
          details: [],
          request_id: request.id,
        },
      });
    }

    const rows = await db
      .select({
        beacon: beaconEntries,
        owner_name: users.display_name,
        project_name: projects.name,
      })
      .from(beaconEntries)
      .leftJoin(users, eq(users.id, beaconEntries.owned_by))
      .leftJoin(projects, eq(projects.id, beaconEntries.project_id))
      .where(beaconRefCondition(id, request.user.org_id))
      .limit(1);
    const row = rows[0];
    const beacon = row ? { ...row.beacon, owner_name: row.owner_name, project_name: row.project_name } : undefined;

    if (!beacon) return notFound(request, reply);

    // Org, Private and Project visibility checks
    const access = await resolveBeaconAccess(beacon, accessActor(request.user));
    if (!access.canRead) return notFound(request, reply);

    (request as any).beacon = beacon;
  };
}
