import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db/index.js';
import { bureauFloors } from '../db/schema/bureau.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type FloorRow = typeof bureauFloors.$inferSelect;

/**
 * Load a floor the caller's org may use: it must exist, belong to `orgId`
 * and not be archived. Returns null otherwise (including a malformed id),
 * so every caller answers "not found" the same way.
 *
 * The one floor lookup for anything that takes a floor id from a client:
 * REST GET /v1/floors/:id, room creation, and the WebSocket
 * `subscribe_floor` frame (which streams the floor's live presence).
 */
export async function loadFloor(floorId: string, orgId: string): Promise<FloorRow | null> {
  if (!floorId || !UUID_RE.test(floorId) || !orgId) return null;
  const [floor] = await db
    .select()
    .from(bureauFloors)
    .where(
      and(
        eq(bureauFloors.id, floorId),
        eq(bureauFloors.org_id, orgId),
        isNull(bureauFloors.archived_at),
      ),
    )
    .limit(1);
  if (!floor) return null;
  // Belt and braces for drivers/mocks that ignore the WHERE clause.
  if (floor.org_id !== orgId || floor.archived_at) return null;
  return floor;
}
