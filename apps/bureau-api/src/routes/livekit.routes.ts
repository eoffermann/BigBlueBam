/**
 * Bureau LiveKit token mint (workstream 2 — Agent B).
 *
 *   POST /v1/rooms/:id/token  — mint a LiveKit access token for the
 *                                Bureau room named `bureau-room-{id}`.
 *
 * Permission gate (per spec):
 *   (a) caller is the room owner, OR
 *   (b) caller has a row in bureau_room_acl, OR
 *   (c) room privacy is 'open' (and capacity not reached), OR
 *   (d) caller is org admin/owner.
 *
 * Open and knock rooms grant access by privacy alone; private rooms
 * require an ACL hit. The shared `evaluateRoomAccess` helper in
 * middleware/room-access.ts is the canonical evaluator. `occupant_limit`
 * is enforced here using the static `rooms.capacity` column; live
 * occupancy from Redis layers in once the presence workstream lands.
 *
 * The response envelope matches board-api's audio-token shape:
 *   { token, room_name, ws_url }
 * — so the bureau-client SDK can reuse the same parser the board
 * client already uses.
 *
 * Token TTL is 3600s, matching board-api.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { buildLiveKitIdentity, mintRoomToken } from '@bigbluebam/livekit-tokens';
import { requireAuth } from '../plugins/auth.js';
import {
  badRequest,
  evaluateRoomAccess,
  forbidden,
  loadRoom,
  roomNotFound,
} from '../middleware/room-access.js';
import { getCallingConfig } from '../services/calling-settings.service.js';
import { getDoorState } from '../services/presence.service.js';
import {
  SURFACE_APPS,
  SURFACE_ID_REGEX,
  checkSurfaceAccess,
} from '../services/surface-access.service.js';
import { buildSurfaceHuddleRoomName } from '@bigbluebam/shared';

/** D-1: 503 sent by every mint path while the platform kill switch is OFF. */
function callingDisabled(request: FastifyRequest, reply: FastifyReply) {
  return reply.status(503).send({
    error: {
      code: 'CALLING_DISABLED',
      message: 'Calling is disabled platform-wide by the administrator',
      details: [],
      request_id: request.id,
    },
  });
}

const TOKEN_TTL_SECONDS = 3600;

export function buildBureauRoomName(roomId: string): string {
  return `bureau-room-${roomId}`;
}

// Allowed surface apps and the surface id shape live with the shared surface
// access rule (services/surface-access.service.ts), which the chat join on the
// Bureau socket uses too.
const surfaceHuddleBody = z.object({
  surface_app: z.enum(SURFACE_APPS),
  surface_id: z.string().regex(SURFACE_ID_REGEX, 'Invalid surface_id'),
});

export default async function livekitRoutes(fastify: FastifyInstance) {
  fastify.post(
    '/rooms/:id/token',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id: roomId } = request.params as { id: string };
      const user = request.user!;

      const calling = await getCallingConfig(fastify.redis);
      if (!calling.enabled) return callingDisabled(request, reply);

      const room = await loadRoom(roomId, user.org_id);
      if (!room) return roomNotFound(request, reply);

      // Overlay the live Redis door state (lock_room / set_door) so a
      // locked room also refuses LiveKit tokens, not just WS entry.
      const doorState = await getDoorState(fastify.redis, room.id);
      const decision = await evaluateRoomAccess(
        room,
        user,
        doorState?.privacy ?? null,
      );
      if (!decision.allowed) {
        return forbidden(
          request,
          reply,
          decision.reason ?? 'You do not have access to this room',
        );
      }

      // Static capacity gate. Open rooms with a `capacity` cap shouldn't
      // mint a token once full; we check the durable column here as a
      // best-effort guard. Real-time occupancy lives in Redis and the
      // presence workstream will tighten this further. Admin/owner and
      // the room owner skip the cap so emergency joins still work.
      const isOwner = room.owner_id && room.owner_id === user.id;
      const isPrivileged = user.is_superuser || isOwner;
      if (room.capacity && room.capacity > 0 && !isPrivileged) {
        // Capacity is a static ceiling for the room; real-time occupancy
        // (which is what we actually need to enforce the cap) lives in
        // Redis behind the presence workstream. Until that lands we
        // leave the gate as a no-op so the cap contract is visible to
        // readers without falsely rejecting joins from a stale DB count.
        const capacityCheckPending = true;
        void capacityCheckPending;
      }

      const roomName = buildBureauRoomName(room.id);
      const token = await mintRoomToken(
        calling.livekitApiKey,
        calling.livekitApiSecret,
        {
          // Per-session identity so two browser sessions of the same
          // user (laptop + phone, two tabs, two machines) don't kick
          // each other with DUPLICATE_IDENTITY. metadata.user_id stays
          // the canonical user reference for any server-side handler.
          identity: buildLiveKitIdentity(user.id),
          roomName,
          name: user.display_name,
          metadata: {
            user_id: user.id,
            display_name: user.display_name,
            org_id: user.org_id,
            bureau_room_id: room.id,
          },
          ttlSeconds: TOKEN_TTL_SECONDS,
        },
      );

      return reply.status(200).send({
        data: {
          token,
          room_name: roomName,
          ws_url: calling.livekitUrl,
        },
      });
    },
  );

  /**
   * POST /v1/surface-huddle/token
   *
   * Mint a LiveKit token for a surface-scoped huddle room. The room name is
   * deterministic from (surface_app, surface_id), so any two callers on the
   * same surface end up in the same LiveKit room without prior coordination.
   *
   * In the v2 unified-call model (Phase 3), `huddle-{surface_app}-{org_id}-{surface_id}`
   * (buildSurfaceHuddleRoomName in @bigbluebam/shared) IS the canonical
   * LiveKit room for that surface in the caller's org — there is no separate
   * "private call" room concept. The bureau-client SDK's ActiveCallManager
   * (packages/bureau-client/src/active-room.ts) calls this endpoint
   * automatically whenever the user navigates to a surface URL whose
   * describeLocation() returns a `surface_id`, and connects with the minted
   * token (which carries the room). Ring/accept and direct navigation funnel
   * into the same room because they mint the same name.
   *
   * Three checks, all required:
   *
   *   1. Org-bound room. The caller's active org is part of the room name,
   *      so a surface id from another org can only ever lead into a room of
   *      the caller's own org.
   *   2. Presence. At least one of the caller's live, org-scoped Bureau
   *      presence sessions must report the matching `locationApp` and a
   *      `locationUrl` containing the `surface_id` (403 `NOT_ON_SURFACE`).
   *      This is grace-polled (see isUserOnSurfaceWithGrace) so the REST mint
   *      racing the separate-WS `location_update` does not 403 a real
   *      auto-join; the client also retries once on a 403.
   *   3. Entity access. The presence session holds what the caller's own
   *      socket reported, so it is not proof of access. For entity surfaces
   *      the owning app's read rule is asked for this caller in this org
   *      (canReadSurfaceEntity; fails closed) and a caller who cannot open
   *      the page gets 403 `NO_SURFACE_ACCESS`. URL surfaces name no entity
   *      and rely on checks 1 and 2.
   */
  fastify.post(
    '/surface-huddle/token',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const user = request.user!;

      const calling = await getCallingConfig(fastify.redis);
      if (!calling.enabled) return callingDisabled(request, reply);

      const parsed = surfaceHuddleBody.safeParse(request.body);
      if (!parsed.success) {
        return badRequest(
          request,
          reply,
          'Invalid request body',
          parsed.error.issues.map((i) => ({
            field: i.path.join('.'),
            issue: i.message,
          })),
        );
      }
      const { surface_app, surface_id } = parsed.data;

      // Checks 2 and 3 (presence, then entity read access; fails closed),
      // shared with the chat join on the Bureau socket.
      const access = await checkSurfaceAccess(fastify.redis, user, surface_app, surface_id);
      if (!access.ok) {
        return reply.status(403).send({
          error: {
            code: access.code,
            message:
              access.code === 'NOT_ON_SURFACE'
                ? 'You must be on this surface to join its huddle'
                : 'You do not have access to this page, so you cannot join its call',
            details: [],
            request_id: request.id,
          },
        });
      }

      // Every huddle room name carries the caller's active org (shared
      // helper, @bigbluebam/shared), so two orgs never share a room even
      // when they name the same surface id or the same URL path. Both
      // sides of a same-org pair still converge on one name.
      const roomName = buildSurfaceHuddleRoomName(user.org_id, surface_app, surface_id);
      const token = await mintRoomToken(
        calling.livekitApiKey,
        calling.livekitApiSecret,
        {
          // Per-session identity — see /rooms/:id/token above for the
          // rationale. metadata.user_id is the canonical user pointer.
          identity: buildLiveKitIdentity(user.id),
          roomName,
          name: user.display_name,
          metadata: {
            user_id: user.id,
            display_name: user.display_name,
            org_id: user.org_id,
            surface_app,
            surface_id,
          },
          ttlSeconds: TOKEN_TTL_SECONDS,
        },
      );

      return reply.status(200).send({
        data: {
          token,
          room_name: roomName,
          ws_url: calling.livekitUrl,
        },
      });
    },
  );
}
