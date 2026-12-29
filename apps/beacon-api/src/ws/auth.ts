import { db } from '../db/index.js';
import { beaconEntries } from '../db/schema/index.js';
import { beaconRefCondition, resolveBeaconAccess } from '../lib/beacon-access.js';

// ---------------------------------------------------------------------------
// WebSocket-specific beacon access checker (Beacon T4 co-editing)
//
// The HTTP middleware (middleware/authorize.ts) couples tightly to
// FastifyRequest/Reply. This module applies the same rules (both use
// lib/beacon-access.ts) but returns a plain object so the WS handler can call
// it without fabricating a request envelope. Mirrors the shape of
// apps/brief-api/src/ws/auth.ts.
//
// Read (hasAccess): the read rule in lib/beacon-access.ts.
// Edit (canEdit): the edit rule in lib/beacon-access.ts, and only when the
// caller can also read the beacon.
//
// A slug resolves inside the caller's org only (slugs are unique per org).
// The resolved beacon UUID is returned so the handler keys the collaboration
// room by UUID, never by the slug the client sent.
// ---------------------------------------------------------------------------

export interface WsAccessResult {
  hasAccess: boolean;
  canEdit: boolean;
  /** UUID of the resolved beacon; null when access is denied. */
  beaconId: string | null;
}

/**
 * Determines whether the given user can connect to a beacon's collaboration
 * room and whether they have edit permissions.
 */
export async function checkBeaconAccessForWs(
  beaconIdOrSlug: string,
  userId: string,
  orgId: string,
  userRole: string,
  isSuperuser: boolean,
): Promise<WsAccessResult> {
  const deny: WsAccessResult = { hasAccess: false, canEdit: false, beaconId: null };

  const [beacon] = await db
    .select({
      id: beaconEntries.id,
      organization_id: beaconEntries.organization_id,
      project_id: beaconEntries.project_id,
      visibility: beaconEntries.visibility,
      owned_by: beaconEntries.owned_by,
      created_by: beaconEntries.created_by,
    })
    .from(beaconEntries)
    .where(beaconRefCondition(beaconIdOrSlug, orgId))
    .limit(1);

  if (!beacon) return deny;

  const access = await resolveBeaconAccess(beacon, {
    userId,
    orgId,
    role: userRole,
    isSuperuser,
  });

  if (!access.canRead) return deny;

  return { hasAccess: true, canEdit: access.canEdit, beaconId: beacon.id };
}
