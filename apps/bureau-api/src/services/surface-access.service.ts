/**
 * Who may use a Bureau surface: its huddle call and its text chat.
 *
 * One rule, used by the surface-huddle token mint (routes/livekit.routes.ts)
 * and by chat_join on the Bureau socket (routes/ws.routes.ts):
 *
 *   * Spatial rooms (a Bureau room id): the same room access rule as entering
 *     the room (evaluateRoomAccess with the live door state), so a locked or
 *     private room's chat stays with the people allowed in.
 *   * Surfaces (a page in another app): the caller must be present on the
 *     surface in their active org, and for entity surfaces (a Brief document,
 *     a Board, a Banter channel, ...) the owning app must say the caller can
 *     read the entity (canReadSurfaceEntity, which fails closed). A reported
 *     location is what the caller's own socket sent, so it is never proof of
 *     access on its own. URL-derived surfaces name no entity and rely on the
 *     org scope plus presence.
 */

import type Redis from 'ioredis';
import { URL_SURFACE_APP } from '@bigbluebam/shared';
import { evaluateRoomAccess, loadRoom } from '../middleware/room-access.js';
import { getDoorState } from './presence.service.js';
import { isUserOnSurfaceWithGrace } from './surface-presence.service.js';
import { canReadSurfaceEntity } from './cross-app-access.service.js';

/** Surface apps a huddle or chat can be about. */
export const SURFACE_APPS = [
  'brief',
  'blueprint',
  'board',
  'bond',
  'bam',
  'beacon',
  'helpdesk',
  'banter',
  'book',
  URL_SURFACE_APP,
] as const;

/** uuid or 1-64 char lowercase-alphanumeric-and-dash slug. */
export const SURFACE_ID_REGEX =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z0-9][a-z0-9-]{0,63})$/;

/** Shape of a URL-derived surface id (deriveUrlSurfaceId in @bigbluebam/shared). */
const URL_SURFACE_ID_RE = /^u[0-9a-f]{16}$/;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The app a page reports (location.app) mapped to its surface app. */
const SURFACE_APP_BY_LOCATION_APP: Record<string, string> = {
  b3: 'bam',
  bam: 'bam',
  brief: 'brief',
  blueprint: 'blueprint',
  board: 'board',
  bond: 'bond',
  beacon: 'beacon',
  helpdesk: 'helpdesk',
  banter: 'banter',
  book: 'book',
};

export type SurfaceAccessResult =
  | { ok: true }
  | { ok: false; code: 'NOT_ON_SURFACE' | 'NO_SURFACE_ACCESS' | 'FORBIDDEN' };

export interface SurfaceCaller {
  id: string;
  org_id: string;
  role: string;
  is_superuser: boolean;
}

/**
 * May `user` use the surface (surfaceApp, surfaceId) in their active org?
 * Presence first, then the entity read check for entity surfaces.
 */
export async function checkSurfaceAccess(
  redis: Redis,
  user: SurfaceCaller,
  surfaceApp: string,
  surfaceId: string,
): Promise<SurfaceAccessResult> {
  const onSurface = await isUserOnSurfaceWithGrace(
    redis,
    user.id,
    user.org_id,
    surfaceApp,
    surfaceId,
  );
  if (!onSurface) return { ok: false, code: 'NOT_ON_SURFACE' };

  if (surfaceApp !== URL_SURFACE_APP) {
    const canRead = await canReadSurfaceEntity({
      orgId: user.org_id,
      userId: user.id,
      surfaceApp,
      surfaceId,
    });
    if (!canRead) return { ok: false, code: 'NO_SURFACE_ACCESS' };
  }
  return { ok: true };
}

/**
 * May `user` join the text chat keyed `roomKey`? The key is a Bureau spatial
 * room id, a URL-derived surface id, or an entity surface id (with the page's
 * reported app naming which app owns it).
 */
export async function checkChatRoomAccess(
  redis: Redis,
  user: SurfaceCaller,
  roomKey: string,
  locationApp: string | null,
): Promise<SurfaceAccessResult> {
  if (UUID_RE.test(roomKey)) {
    const room = await loadRoom(roomKey, user.org_id);
    if (room) {
      const doorState = await getDoorState(redis, room.id);
      const decision = await evaluateRoomAccess(room, user, doorState?.privacy ?? null);
      return decision.allowed ? { ok: true } : { ok: false, code: 'FORBIDDEN' };
    }
  }

  if (URL_SURFACE_ID_RE.test(roomKey)) {
    return checkSurfaceAccess(redis, user, URL_SURFACE_APP, roomKey);
  }

  const surfaceApp = locationApp ? SURFACE_APP_BY_LOCATION_APP[locationApp] : undefined;
  if (!surfaceApp || !SURFACE_ID_REGEX.test(roomKey)) {
    return { ok: false, code: 'NO_SURFACE_ACCESS' };
  }
  return checkSurfaceAccess(redis, user, surfaceApp, roomKey);
}
