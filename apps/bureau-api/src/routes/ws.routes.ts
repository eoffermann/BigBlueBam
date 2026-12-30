/**
 * Bureau WebSocket hub (workstream 2 — Agent B).
 *
 *   GET /bureau/ws  — raw WebSocket upgrade, authenticated at handshake time
 *                     by the shared session cookie or a device (bbs_) token.
 *
 * Implements §8 of the bureau design doc: an 11-message client→server and
 * 11-message server→client protocol over JSON frames, with Redis PubSub
 * as the cross-instance fan-out and Redis hashes/sets as the live presence
 * substrate (§7).
 *
 * Topology:
 *   - One Redis subscriber per socket (sub-mode can't multiplex normal cmds).
 *     Channels: bureau:floor:{floorId}, bureau:room:{roomId}, user:{userId}.
 *   - Writes go through fastify.redis (the shared connection from
 *     plugins/redis.ts).
 *   - presence-mutation helpers (presenceService.*) live inline in this
 *     file because workstream 2 is a sprint-shape and the broader
 *     service module hasn't been carved out yet. They follow the exact
 *     Redis key layout from §7 of the design doc so a future refactor
 *     can lift them verbatim into a dedicated services/presence.service.ts.
 *
 * Authentication: lib/socket-identity.ts, shared with the board, beacon and
 * brief sockets. The org follows the REST order (X-Org-Id, then the
 * session's active org, then the default membership). A missing, invalid
 * or refused credential closes 4001 with a reason; an X-Org-Id the user is
 * not a member of closes 4003 NOT_A_MEMBER (WS_CLOSE in @bigbluebam/shared).
 * This replaced the earlier 4401; bureau-client treats 4001, 4003 and 4401
 * as final.
 *
 * LiveKit handoff: on enter_room, we mint a token via
 * @bigbluebam/livekit-tokens for `bureau-room-{roomId}` with a 3600s TTL
 * and push a livekit_token frame to the connecting socket. Matches the
 * REST handler in livekit.routes.ts.
 *
 * Bolt events: user.entered_room / user.left_room / status.changed /
 * room.locked / knock.requested / knock.resolved are fired through the
 * typed wrappers in apps/bureau-api/src/lib/bureau-events.ts so the
 * Wave 0.4 catalog drift guard stays clean (bare event names + explicit
 * `source: 'bureau'`).
 */

import type { FastifyInstance } from 'fastify';
import type { WebSocket } from '@fastify/websocket';
import Redis from 'ioredis';
import { and, eq, sql } from 'drizzle-orm';
import { buildLiveKitIdentity, mintRoomToken } from '@bigbluebam/livekit-tokens';
import { nanoid } from 'nanoid';
import { WS_CLOSE, WS_EARLY_FRAME_LIMIT } from '@bigbluebam/shared';
import { db } from '../db/index.js';
import { resolveSocketIdentity, startSocketRecheck } from '../lib/socket-identity.js';
import { loadFloor } from '../lib/floor-access.js';
import { bureauKnocks, bureauSummons } from '../db/schema/bureau.js';
import { env } from '../env.js';
import {
  canLockRoomDecision,
  canSetDoorDecision,
  evaluateRoomAccess,
  hasRoomAclEntry,
  loadRoom,
} from '../middleware/room-access.js';
import {
  emitKnockRequested,
  emitKnockResolved,
  emitRoomLocked,
  emitStatusChanged,
  emitUserEnteredRoom,
  emitUserLeftRoom,
  type KnockResolution,
} from '../lib/bureau-events.js';
import { isUserInDnd } from '../services/dnd-check.service.js';
import { takeRingRecord } from '../services/ring.service.js';
import { getCallingConfig } from '../services/calling-settings.service.js';
import * as presence from '../services/presence.service.js';
import {
  channels as presenceChannels,
  mirrorPresenceToShared,
  publishChatEvent,
  publishPresenceDelta,
  publishRoomEvent,
  publishUserTarget,
} from '../services/presence-publisher.service.js';
import * as chat from '../services/chat.service.js';
import { checkChatRoomAccess } from '../services/surface-access.service.js';
import {
  fanOutSummon,
  grantAccessAndSummon,
  planSummon,
  recordSummon,
  reportDenials,
} from '../services/summon.service.js';
import { scheduleKnockTimeout } from '../services/knock-queue.service.js';
import { filterActiveOrgMembers } from '../services/org-membership.service.js';
import { toSuiteNavPath } from '@bigbluebam/shared';
import {
  startFollow,
  stopFollow,
  getFollowers,
  getLeader,
  endLeaderBrings,
  createRequest,
  takeRequest,
  setBringTarget,
  getBringTarget,
  touchBring,
  isBringLeaderAlive,
} from '../lib/bring-state.js';

// ─────────────────────────────────────────────────────────────────────
// Per-socket connection record
// ─────────────────────────────────────────────────────────────────────

interface ConnectedClient {
  ws: WebSocket;
  /** Per-socket Redis subscriber (separate connection: sub-mode can't multiplex). */
  subscriber: Redis;
  /** Stable id for this socket, used as the presence sessionId in Redis. */
  sessionId: string;
  userId: string;
  orgId: string;
  displayName: string;
  isSuperuser: boolean;
  /** Active floor (subscribed via subscribe_floor); null until the client picks one. */
  floorId: string | null;
  /** Active room (set after enter_room, cleared on leave_room). */
  roomId: string | null;
  /** Last status reported by set_status — defaults to 'available'. */
  status: string;
  /** Last reported location triple (for presence_delta repaints). */
  locationUrl: string | null;
  locationApp: string | null;
  locationLabel: string | null;
  /** When this socket entered its current room — used to compute session_duration_ms. */
  roomEnteredAt: number | null;
  /** Rate-limit window state. */
  msgCount: number;
  msgWindowStart: number;
  /** Set of pubsub channels this socket has subscribed to, for cleanup. */
  channels: Set<string>;
  /** Room chat the socket is joined to (one at a time, like floors). */
  chatRoomKey: string | null;
}

/** Per-socket WS message rate-limit window (matches board-api defaults). */
const WS_RATE_LIMIT_MAX = 120;
const WS_RATE_LIMIT_WINDOW_MS = 10_000;

/** Bureau room name format used for the LiveKit room — matches livekit.routes.ts. */
function buildBureauRoomName(roomId: string): string {
  return `bureau-room-${roomId}`;
}

/** Allowed presence-status enum (mirrors the spec). */
const ALLOWED_STATUS = new Set([
  'available',
  'busy',
  'dnd',
  'focus',
  'away',
  'in_meeting',
]);

/** Allowed door-privacy enum (mirrors the bureau_rooms.privacy_default values). */
const ALLOWED_PRIVACY = new Set(['open', 'knock', 'private']);

// ─────────────────────────────────────────────────────────────────────
// Presence + pub/sub live in services/presence.service.ts and
// services/presence-publisher.service.ts (D-10 consolidation — the §7
// Redis layout used to be re-implemented inline here). The channel-name
// builders below are aliases so the subscribe/unsubscribe call sites read
// the same as before.
// ─────────────────────────────────────────────────────────────────────

const floorChannel = presenceChannels.floor;
const roomChannel = presenceChannels.room;
const userChannel = presenceChannels.user;
const chatChannel = presenceChannels.chat;

// ─────────────────────────────────────────────────────────────────────
// Outbound frame helpers
// ─────────────────────────────────────────────────────────────────────

function frame(type: string, data: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, data, timestamp: new Date().toISOString() });
}

function safeSend(ws: WebSocket, payload: string): void {
  if (ws.readyState === 1) {
    try {
      ws.send(payload);
    } catch {
      // Socket may have torn down between the readyState check and send.
      // No remediation: the close handler will run shortly.
    }
  }
}

// ─────────────────────────────────────────────────────────────────────
// Route registration
// ─────────────────────────────────────────────────────────────────────

export default async function wsRoutes(fastify: FastifyInstance) {
  fastify.get('/bureau/ws', { websocket: true }, async (socket, request) => {
    // ── D-13: buffer frames that arrive during async setup. ──
    // Everything between here and the real message handler binding at the
    // bottom of this function awaits DB lookups + Redis connects. A client
    // that sends immediately after the upgrade (the bureau-client SDK
    // flushes its outbound queue on 'open', BEFORE the `connected` frame)
    // would otherwise have those frames silently dropped — `ws` discards
    // messages emitted while no 'message' listener is attached. Buffer
    // them now and replay them, in order, once the handler is bound.
    const preInitFrames: Array<Buffer | string> = [];
    const earlyMessageListener = (raw: Buffer | string) => {
      // Cap the buffer so a flooding client can't balloon memory while we
      // are still authenticating it. 100 frames is far beyond anything a
      // legitimate client sends pre-`connected`.
      if (preInitFrames.length < WS_EARLY_FRAME_LIMIT) {
        preInitFrames.push(raw);
      } else {
        // Refuse the socket rather than drop frames silently.
        preInitFrames.length = 0;
        socket.close(WS_CLOSE.RATE_LIMITED, 'Rate limit exceeded');
      }
    };
    socket.on('message', earlyMessageListener);

    // Set once the identity is known (startSocketRecheck); stopped on close.
    let stopRecheck: () => void = () => {};
    socket.on('close', () => stopRecheck());
    socket.on('error', () => stopRecheck());

    // ── Authenticate at handshake time: cookie session or device (bbs_)
    //    token, with the REST org order: X-Org-Id, then the session's active
    //    org (switch-org), then the default membership. ──
    const identity = await resolveSocketIdentity(request);
    if (!identity.ok) {
      socket.close(identity.code, identity.reason);
      return;
    }
    // The client may have gone while auth ran; its close event has fired.
    if (socket.readyState !== socket.OPEN) return;

    const { userId, orgId, displayName, isSuperuser } = identity;
    // The caller's role in orgId, used by the door / lock / knock permission
    // checks below.
    const userRole = identity.role;

    // A device-token socket re-validates its session, membership and role
    // every DEVICE_SOCKET_RECHECK_MS (lib/socket-identity.ts).
    stopRecheck = startSocketRecheck(socket, request, identity, fastify.log);

    // ── Per-socket Redis subscriber. We pub from fastify.redis (the
    //    shared connection) and sub from THIS connection only, because
    //    Redis sub-mode can't multiplex normal commands. The connection
    //    closes on socket close.
    const subscriber = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 3,
      lazyConnect: true,
    });
    try {
      await subscriber.connect();
    } catch (err) {
      fastify.log.error({ err }, 'Bureau WS subscriber connect failed');
      socket.close(1011, 'Redis unavailable');
      return;
    }
    // Gone while the subscriber connected: no presence session exists yet.
    if (socket.readyState !== socket.OPEN) {
      await subscriber.quit().catch(() => {});
      return;
    }

    const client: ConnectedClient = {
      ws: socket,
      subscriber,
      sessionId: nanoid(16),
      userId,
      orgId,
      displayName,
      isSuperuser,
      floorId: null,
      roomId: null,
      status: 'available',
      locationUrl: null,
      locationApp: null,
      locationLabel: null,
      roomEnteredAt: null,
      msgCount: 0,
      msgWindowStart: Date.now(),
      channels: new Set<string>(),
      chatRoomKey: null,
    };

    // Open the durable presence session and subscribe to the user's
    // own targeted channel so summons/knocks reach them out of the box.
    await presence.createSession(fastify.redis, {
      sessionId: client.sessionId,
      userId,
      isAgent: false,
      orgId,
      device: 'web',
    });

    // Forward every PubSub message verbatim to the socket. The publisher
    // is responsible for framing (we use the same {type,data,timestamp}
    // envelope on every channel). MUST be attached BEFORE the first
    // subscribe (D-13): ioredis delivers messages the moment a channel is
    // subscribed, so a ring/knock/summon published in the gap between
    // subscribe-completion and listener attachment was silently dropped.
    subscriber.on('message', (_channel: string, message: string) => {
      safeSend(socket, message);
    });

    const personalChannel = userChannel(userId);
    await subscriber.subscribe(personalChannel);
    client.channels.add(personalChannel);

    safeSend(
      socket,
      frame('connected', { user_id: userId, session_id: client.sessionId }),
    );

    // ── Bring resume ──
    // A Bring leads people across apps, and a cross-app navigation is a full
    // page reload that closes and reopens this socket. Re-attach the user to
    // any bring they were in before the reload so the follow survives every
    // hop, not just the first: re-extend their leases, then replay the role
    // frame so the freshly-booted client restores its leading/following UI
    // (and a follower catches up to wherever the leader is now).
    try {
      await touchBring(fastify.redis, orgId, userId);
      const resumeLeader = await getLeader(fastify.redis, orgId, userId);
      if (resumeLeader) {
        const tgt = await getBringTarget(fastify.redis, orgId, resumeLeader);
        if (tgt) {
          safeSend(
            socket,
            frame('bring_begin', {
              leaderId: resumeLeader,
              leaderName: tgt.leaderName,
              url: tgt.url,
              app: tgt.app,
              label: tgt.label,
              resumed: true,
            }),
          );
        }
      }
      const resumeFollowers = await getFollowers(fastify.redis, orgId, userId);
      if (resumeFollowers.length > 0) {
        safeSend(
          socket,
          frame('bring_started', {
            granted: [],
            requested: [],
            following: resumeFollowers.length,
          }),
        );
      }
    } catch (err) {
      fastify.log.warn({ err, userId }, 'Bureau WS bring resume failed');
    }

    // ── Helpers that are closures over `client` / `ctx` ──

    async function publishFloor(floorId: string, payload: string) {
      await publishPresenceDelta(fastify.redis, floorId, payload);
    }
    async function publishRoom(roomId: string, payload: string) {
      await publishRoomEvent(fastify.redis, roomId, payload);
    }
    async function publishUser(targetUserId: string, payload: string) {
      await publishUserTarget(fastify.redis, targetUserId, payload);
    }

    /** Door-state permission check. Owners of offices may set their own;
     *  shared-room privacy requires either the ACL `manager` role or org
     *  admin/owner. We borrow the room-access middleware for the ACL probe
     *  and inline the role check. */
    async function canSetDoor(
      room: { id: string; type: string; owner_id: string | null },
    ): Promise<boolean> {
      // Resolve the only DB-bound fact (shared-room ACL manager role) only
      // when the pure decision actually needs it — superuser / admin / office
      // owner short-circuit without a query. We re-query here because
      // hasRoomAclEntry only checks presence, not role.
      let hasAclManagerRole = false;
      if (!isSuperuser && room.type !== 'office') {
        const { bureauRoomAcl } = await import('../db/schema/bureau.js');
        const [aclRow] = await db
          .select({ role: bureauRoomAcl.role })
          .from(bureauRoomAcl)
          .where(
            and(
              eq(bureauRoomAcl.room_id, room.id),
              eq(bureauRoomAcl.user_id, userId),
            ),
          )
          .limit(1);
        hasAclManagerRole = aclRow?.role === 'manager';
      }
      return canSetDoorDecision({
        isSuperuser,
        role: userRole,
        room,
        userId,
        hasAclManagerRole,
      });
    }

    /** Lock-room permission: "anyone in a shared room can lock/unlock"
     *  per §8. We additionally require the caller to currently be inside
     *  said room. Office rooms require the owner. */
    async function canLockRoom(room: {
      id: string;
      type: string;
      owner_id: string | null;
    }): Promise<boolean> {
      const isInRoom = client.roomId === room.id;
      // Only hit the ACL table when the pure decision would actually need it
      // (non-privileged, non-office, not currently in the room).
      let hasAclEntry = false;
      if (
        !isSuperuser &&
        room.type !== 'office' &&
        !isInRoom
      ) {
        hasAclEntry = await hasRoomAclEntry(room.id, userId);
      }
      return canLockRoomDecision({
        isSuperuser,
        role: userRole,
        room,
        userId,
        isInRoom,
        hasAclEntry,
      });
    }

    const handleMessage = async (raw: Buffer | string) => {
      // ── Per-socket rate limit ──
      const now = Date.now();
      if (now - client.msgWindowStart > WS_RATE_LIMIT_WINDOW_MS) {
        client.msgCount = 0;
        client.msgWindowStart = now;
      }
      client.msgCount++;
      if (client.msgCount > WS_RATE_LIMIT_MAX) {
        socket.close(4429, 'Rate limit exceeded');
        return;
      }

      let msg: { type?: string; [k: string]: unknown };
      try {
        msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString());
      } catch {
        safeSend(
          socket,
          frame('error', { code: 'BAD_FRAME', message: 'Invalid JSON' }),
        );
        return;
      }
      if (!msg || typeof msg.type !== 'string') {
        safeSend(
          socket,
          frame('error', { code: 'BAD_FRAME', message: 'Missing type' }),
        );
        return;
      }

      try {
        switch (msg.type) {
          // ──────────────────────────────────────────────
          case 'subscribe_floor': {
            const requestedFloorId = typeof msg.floorId === 'string' ? msg.floorId : null;
            if (!requestedFloorId) break;

            // Only a live floor of the caller's own org (the same lookup as
            // REST GET /v1/floors/:id). Anything else gets no subscription,
            // no snapshot and no presence stamp.
            const floorRow = await loadFloor(requestedFloorId, orgId);
            if (!floorRow) {
              safeSend(
                socket,
                frame('error', { code: 'NOT_FOUND', message: 'Floor not found' }),
              );
              break;
            }
            const floorId = floorRow.id;

            // Unsubscribe any previously subscribed floor so the socket
            // doesn't bleed events from multiple floors at once.
            if (client.floorId && client.floorId !== floorId) {
              const oldChan = floorChannel(client.floorId);
              if (client.channels.has(oldChan)) {
                await subscriber.unsubscribe(oldChan);
                client.channels.delete(oldChan);
              }
            }
            const chan = floorChannel(floorId);
            await subscriber.subscribe(chan);
            client.channels.add(chan);
            client.floorId = floorId;

            // Mirror floor onto the session hash so the floor reaper /
            // presence aggregator sees the join.
            await presence.setFloor(fastify.redis, client.sessionId, floorId);

            const snapshot = await presence.snapshotFloor(fastify.redis, floorId);
            safeSend(
              socket,
              frame('presence_snapshot', {
                floorId,
                occupancy: snapshot.occupancy,
                roomState: snapshot.roomState,
              }),
            );
            break;
          }

          // ──────────────────────────────────────────────
          case 'enter_room': {
            const roomId = typeof msg.roomId === 'string' ? msg.roomId : null;
            if (!roomId) break;

            const room = await loadRoom(roomId, orgId);
            if (!room) {
              safeSend(
                socket,
                frame('error', { code: 'NOT_FOUND', message: 'Room not found' }),
              );
              break;
            }

            // Live door-state overlay: a lock_room / set_door override in
            // Redis takes precedence over the DB privacy_default, so locked
            // rooms actually keep non-ACL members out.
            const doorState = await presence.getDoorState(fastify.redis, roomId);
            const decision = await evaluateRoomAccess(
              room,
              {
                id: userId,
                role: userRole,
                is_superuser: isSuperuser,
              },
              doorState?.privacy ?? null,
            );
            if (!decision.allowed) {
              safeSend(
                socket,
                frame('error', {
                  code: 'FORBIDDEN',
                  message:
                    decision.reason ?? 'You do not have access to this room',
                }),
              );
              break;
            }

            // Leave the prior room first so room counts stay accurate and
            // both rooms see the transition. Bolt user.left_room fires for
            // the prior room before user.entered_room for the new one.
            if (client.roomId && client.roomId !== roomId) {
              // leaveRoom throws when the session HASH has lapsed mid-flight;
              // fall back to the socket's own mirror so the leave events
              // still go out (matches the old inline tolerance).
              let left: { previousRoomId: string | null; floorId: string | null };
              try {
                left = await presence.leaveRoom(fastify.redis, client.sessionId);
              } catch {
                left = { previousRoomId: client.roomId, floorId: client.floorId };
              }
              if (left.previousRoomId) {
                const leftPayload = frame('room_leave', {
                  roomId: left.previousRoomId,
                  userId,
                });
                await publishRoom(left.previousRoomId, leftPayload);
                if (left.floorId) {
                  await publishFloor(
                    left.floorId,
                    frame('presence_delta', { userId, roomId: null }),
                  );
                }
                emitUserLeftRoom(orgId, userId, {
                  room: { id: left.previousRoomId, floor_id: left.floorId ?? null },
                  user: { id: userId, name: displayName },
                  session_duration_ms: client.roomEnteredAt
                    ? Date.now() - client.roomEnteredAt
                    : undefined,
                  actor: { id: userId },
                  org: { id: orgId },
                }).catch(() => {
                  /* fire-and-forget */
                });
              }
            }

            // Cross-floor entry: when the room lives on a floor the socket
            // is not currently subscribed to (e.g. the SDK's enterRoom()
            // jumps straight into a room on another floor without a prior
            // subscribe_floor), move the floor subscription so the socket
            // receives the NEW floor's presence deltas and stops getting the
            // old floor's. Mirrors the subscribe_floor dance.
            if (room.floor_id !== client.floorId) {
              if (client.floorId) {
                const oldFloorChan = floorChannel(client.floorId);
                if (client.channels.has(oldFloorChan)) {
                  await subscriber.unsubscribe(oldFloorChan);
                  client.channels.delete(oldFloorChan);
                }
              }
              const newFloorChan = floorChannel(room.floor_id);
              if (!client.channels.has(newFloorChan)) {
                await subscriber.subscribe(newFloorChan);
                client.channels.add(newFloorChan);
              }
            }

            // Auto-subscribe to the new room channel so the entering
            // socket receives subsequent room events without an explicit
            // subscribe message.
            const newRoomChan = roomChannel(roomId);
            if (!client.channels.has(newRoomChan)) {
              await subscriber.subscribe(newRoomChan);
              client.channels.add(newRoomChan);
            }

            await presence.enterRoom(
              fastify.redis,
              client.sessionId,
              roomId,
              room.floor_id,
            );
            client.roomId = roomId;
            client.floorId = room.floor_id;
            client.roomEnteredAt = Date.now();

            // Snapshot the room's current occupants to the entering socket so
            // the docked box shows everyone already here instead of "Just
            // you" until the next mover. The roster includes the entering
            // user; the SDK filters self out. Sent before the broadcast
            // room_enter below so the joiner's own list is complete first.
            const roomOccupants = await presence.getRoomOccupants(
              fastify.redis,
              roomId,
            );
            safeSend(
              socket,
              frame('room_occupants', { roomId, userIds: roomOccupants }),
            );

            // Mint a LiveKit token so the connecting socket can join
            // audio without a follow-up REST call. Credentials resolve
            // through the calling-settings service (system_settings over
            // env, D-1); when the platform kill switch is OFF the user
            // still enters the room but gets no audio token.
            const roomName = buildBureauRoomName(roomId);
            const calling = await getCallingConfig(fastify.redis);
            if (!calling.enabled) {
              safeSend(
                socket,
                frame('error', {
                  code: 'CALLING_DISABLED',
                  message:
                    'Calling is disabled platform-wide; room joined without audio',
                }),
              );
            } else {
              try {
                const token = await mintRoomToken(
                  calling.livekitApiKey,
                  calling.livekitApiSecret,
                  {
                    // Per-session identity so concurrent sessions of
                    // the same user don't eject each other (LiveKit
                    // DUPLICATE_IDENTITY). user_id stays in metadata.
                    identity: buildLiveKitIdentity(userId),
                    roomName,
                    name: displayName,
                    metadata: {
                      user_id: userId,
                      display_name: displayName,
                      org_id: orgId,
                      bureau_room_id: roomId,
                    },
                    ttlSeconds: 3600,
                  },
                );
                safeSend(
                  socket,
                  frame('livekit_token', {
                    roomName,
                    token,
                    url: calling.livekitUrl,
                  }),
                );
              } catch (err) {
                fastify.log.error(
                  { err, roomId, userId },
                  'Bureau WS failed to mint LiveKit token',
                );
                safeSend(
                  socket,
                  frame('error', {
                    code: 'LIVEKIT_MINT_FAILED',
                    message: 'Audio token unavailable; room joined without audio',
                  }),
                );
              }
            }

            const enterPayload = frame('room_enter', { roomId, userId });
            await publishRoom(roomId, enterPayload);
            await publishFloor(
              room.floor_id,
              frame('presence_delta', { userId, roomId }),
            );

            emitUserEnteredRoom(orgId, userId, {
              room: {
                id: roomId,
                name: room.type, // room.name not exposed by loadRoom; use type as a stand-in label
                type: room.type,
                floor_id: room.floor_id,
              },
              livekit_room: roomName,
              user: { id: userId, name: displayName },
              actor: { id: userId, name: displayName },
              org: { id: orgId },
            }).catch(() => {
              /* fire-and-forget */
            });
            await mirrorPresenceToShared(
              fastify.redis,
              userId,
              client.status as presence.PresenceStatus,
              { orgId, roomId },
            );
            break;
          }

          // ──────────────────────────────────────────────
          case 'leave_room': {
            let left: { previousRoomId: string | null; floorId: string | null };
            try {
              left = await presence.leaveRoom(fastify.redis, client.sessionId);
            } catch {
              left = { previousRoomId: client.roomId, floorId: client.floorId };
            }
            client.roomId = null;
            client.roomEnteredAt = null;
            if (left.previousRoomId) {
              const leavePayload = frame('room_leave', {
                roomId: left.previousRoomId,
                userId,
              });
              await publishRoom(left.previousRoomId, leavePayload);
              if (left.floorId) {
                await publishFloor(
                  left.floorId,
                  frame('presence_delta', { userId, roomId: null }),
                );
              }
              // Also unsubscribe the per-socket subscriber from the room
              // channel so we don't receive our own leave echo from
              // mid-flight publishes.
              const chan = roomChannel(left.previousRoomId);
              if (client.channels.has(chan)) {
                await subscriber.unsubscribe(chan);
                client.channels.delete(chan);
              }
              emitUserLeftRoom(orgId, userId, {
                room: { id: left.previousRoomId, floor_id: left.floorId ?? null },
                user: { id: userId, name: displayName },
                actor: { id: userId },
                org: { id: orgId },
              }).catch(() => {
                /* fire-and-forget */
              });
            }
            await mirrorPresenceToShared(
              fastify.redis,
              userId,
              client.status as presence.PresenceStatus,
              { orgId, roomId: null },
            );
            break;
          }

          // ──────────────────────────────────────────────
          case 'heartbeat': {
            await presence.heartbeat(fastify.redis, client.sessionId);
            // Bring: re-extend my follow/leader leases so the session survives
            // brief reconnects, and self-eject if the leader I follow has
            // vanished (their target lease lapsed → they stopped heartbeating).
            try {
              await touchBring(fastify.redis, orgId, userId);
              const hbLeader = await getLeader(fastify.redis, orgId, userId);
              if (
                hbLeader &&
                !(await isBringLeaderAlive(fastify.redis, orgId, hbLeader))
              ) {
                await stopFollow(fastify.redis, orgId, hbLeader, userId);
                safeSend(
                  socket,
                  frame('bring_end', { reason: 'leader_disconnected' }),
                );
              }
            } catch (err) {
              fastify.log.warn({ err, userId }, 'Bureau WS bring heartbeat failed');
            }
            break;
          }

          // ──────────────────────────────────────────────
          case 'set_status': {
            const status =
              typeof msg.status === 'string' && ALLOWED_STATUS.has(msg.status)
                ? msg.status
                : null;
            if (!status) {
              safeSend(
                socket,
                frame('error', {
                  code: 'BAD_FRAME',
                  message: 'Invalid status value',
                }),
              );
              break;
            }
            const statusText =
              typeof msg.statusText === 'string' ? msg.statusText : undefined;
            const emoji = typeof msg.emoji === 'string' ? msg.emoji : undefined;
            // Read-before-write to keep the Bolt event's previous/current
            // pair (the consolidated setStatus doesn't return the old value).
            const prev =
              (await presence.getSession(fastify.redis, client.sessionId))
                ?.status ?? null;
            await presence.setStatus(
              fastify.redis,
              client.sessionId,
              status as presence.PresenceStatus,
              statusText,
              emoji,
            );
            client.status = status;

            const payload = frame('status_changed', {
              userId,
              status,
              statusText: statusText ?? null,
              emoji: emoji ?? null,
            });
            if (client.floorId) await publishFloor(client.floorId, payload);
            if (client.roomId) await publishRoom(client.roomId, payload);

            emitStatusChanged(orgId, userId, {
              user: { id: userId },
              status: { previous: prev, current: status },
              actor: { id: userId },
              org: { id: orgId },
            }).catch(() => {
              /* fire-and-forget */
            });
            await mirrorPresenceToShared(
              fastify.redis,
              userId,
              status as presence.PresenceStatus,
              { orgId, roomId: client.roomId },
            );
            break;
          }

          // ──────────────────────────────────────────────
          case 'set_door': {
            const roomId = typeof msg.roomId === 'string' ? msg.roomId : null;
            const privacy =
              typeof msg.privacy === 'string' && ALLOWED_PRIVACY.has(msg.privacy)
                ? msg.privacy
                : null;
            if (!roomId || !privacy) {
              safeSend(
                socket,
                frame('error', {
                  code: 'BAD_FRAME',
                  message: 'roomId and privacy required',
                }),
              );
              break;
            }
            const room = await loadRoom(roomId, orgId);
            if (!room) {
              safeSend(
                socket,
                frame('error', { code: 'NOT_FOUND', message: 'Room not found' }),
              );
              break;
            }
            if (!(await canSetDoor(room))) {
              safeSend(
                socket,
                frame('error', {
                  code: 'FORBIDDEN',
                  message: 'You do not have permission to set this door',
                }),
              );
              break;
            }
            // An explicit door set is a fresh baseline — clear any
            // lock-restore memory so a later lock/unlock round-trips back to
            // THIS privacy, not whatever predated it.
            await presence.setDoor(
              fastify.redis,
              roomId,
              privacy as presence.RoomPrivacy,
              userId,
              { prevPrivacy: null },
            );
            const payload = frame('door_changed', {
              roomId,
              privacy,
              by: userId,
            });
            await publishRoom(roomId, payload);
            if (room.floor_id) await publishFloor(room.floor_id, payload);
            break;
          }

          // ──────────────────────────────────────────────
          case 'lock_room': {
            const roomId = typeof msg.roomId === 'string' ? msg.roomId : null;
            const locked = typeof msg.locked === 'boolean' ? msg.locked : null;
            if (!roomId || locked === null) {
              safeSend(
                socket,
                frame('error', {
                  code: 'BAD_FRAME',
                  message: 'roomId and locked required',
                }),
              );
              break;
            }
            const room = await loadRoom(roomId, orgId);
            if (!room) {
              safeSend(
                socket,
                frame('error', { code: 'NOT_FOUND', message: 'Room not found' }),
              );
              break;
            }
            if (!(await canLockRoom(room))) {
              safeSend(
                socket,
                frame('error', {
                  code: 'FORBIDDEN',
                  message: 'You do not have permission to lock this room',
                }),
              );
              break;
            }
            // Treat "locked" as a door override flipped to private. On
            // UNLOCK, restore the door to whatever it was before the lock
            // (a prior set_door override, e.g. 'knock'), not the DB default —
            // so locking then unlocking an office that was on 'knock' lands
            // back on 'knock'. The pre-lock privacy is remembered in the
            // door-state hash's prevPrivacy field while the lock is active.
            const priorDoor = await presence.getDoorState(fastify.redis, roomId);
            const effectiveBefore =
              priorDoor?.privacy ?? room.privacy_default;
            let nextPrivacy: presence.RoomPrivacy;
            if (locked) {
              // Preserve an already-stored restore target across a re-lock;
              // otherwise capture the current effective privacy.
              const restoreTarget = priorDoor?.prevPrivacy ?? effectiveBefore;
              nextPrivacy = 'private';
              await presence.setDoor(
                fastify.redis,
                roomId,
                nextPrivacy,
                userId,
                { prevPrivacy: restoreTarget as presence.RoomPrivacy },
              );
            } else {
              nextPrivacy = (priorDoor?.prevPrivacy ??
                room.privacy_default) as presence.RoomPrivacy;
              // Clear the lock-restore memory now that we've consumed it.
              await presence.setDoor(
                fastify.redis,
                roomId,
                nextPrivacy,
                userId,
                { prevPrivacy: null },
              );
            }

            const payload = frame('room_locked', {
              roomId,
              locked,
              by: userId,
            });
            await publishRoom(roomId, payload);
            if (room.floor_id) await publishFloor(room.floor_id, payload);

            if (locked) {
              emitRoomLocked(orgId, userId, {
                room: { id: roomId, name: null },
                privacy: {
                  previous: effectiveBefore,
                  current: nextPrivacy,
                },
                reason: 'ws_lock',
                actor: { id: userId },
                org: { id: orgId },
              }).catch(() => {
                /* fire-and-forget */
              });
            }
            break;
          }

          // ──────────────────────────────────────────────
          case 'knock': {
            const roomId = typeof msg.roomId === 'string' ? msg.roomId : null;
            const message =
              typeof msg.message === 'string' ? msg.message.slice(0, 1000) : null;
            if (!roomId) break;

            const room = await loadRoom(roomId, orgId);
            if (!room) {
              safeSend(
                socket,
                frame('error', { code: 'NOT_FOUND', message: 'Room not found' }),
              );
              break;
            }
            if (room.type !== 'office') {
              safeSend(
                socket,
                frame('error', {
                  code: 'BAD_REQUEST',
                  message: 'Only office rooms can be knocked on',
                }),
              );
              break;
            }
            if (!room.owner_id) {
              safeSend(
                socket,
                frame('error', {
                  code: 'BAD_REQUEST',
                  message: 'This office has no occupant to receive a knock',
                }),
              );
              break;
            }
            if (room.owner_id === userId) {
              safeSend(
                socket,
                frame('error', {
                  code: 'BAD_REQUEST',
                  message: 'You cannot knock on your own office',
                }),
              );
              break;
            }

            // §4.3 DND check — same semantics as the REST route, just
            // shaped as a WS event. No row is persisted, no Bolt event
            // fires; the visitor receives knock_resolved with
            // decision: 'dnd_blocked' and can follow up via the
            // /v1/knocks/leave-note REST endpoint if they want.
            const ownerDndForKnock = await isUserInDnd(fastify.redis, room.owner_id);
            if (ownerDndForKnock) {
              safeSend(
                socket,
                frame('knock_resolved', {
                  knockId: null,
                  roomId,
                  decision: 'dnd_blocked',
                  leave_a_note_endpoint: '/v1/knocks/leave-note',
                }),
              );
              break;
            }

            const [created] = await db
              .insert(bureauKnocks)
              .values({
                org_id: orgId,
                room_id: roomId,
                visitor_id: userId,
                owner_id: room.owner_id,
                status: 'pending',
                message,
              })
              .returning({
                id: bureauKnocks.id,
                owner_id: bureauKnocks.owner_id,
                room_id: bureauKnocks.room_id,
                visitor_id: bureauKnocks.visitor_id,
              });
            if (!created) break;

            // §4.3 schedule the 30s timeout. Fire-and-forget.
            void scheduleKnockTimeout(created.id);

            const ownerId = created.owner_id;
            await publishUser(
              ownerId,
              frame('knock_incoming', {
                knockId: created.id,
                visitor: { id: userId, name: displayName },
                roomId,
                message,
              }),
            );
            emitKnockRequested(orgId, userId, {
              knock: { id: created.id },
              room: { id: roomId, name: null },
              visitor: { id: userId, name: displayName },
              owner: { id: ownerId },
              message,
              actor: { id: userId },
              org: { id: orgId },
            }).catch(() => {
              /* fire-and-forget */
            });

            safeSend(
              socket,
              frame('knock_sent', { knockId: created.id, roomId }),
            );
            break;
          }

          // ──────────────────────────────────────────────
          case 'knock_respond': {
            const knockId = typeof msg.knockId === 'string' ? msg.knockId : null;
            const decision =
              typeof msg.decision === 'string' &&
              (msg.decision === 'admit' ||
                msg.decision === 'defer' ||
                msg.decision === 'decline')
                ? msg.decision
                : null;
            if (!knockId || !decision) {
              safeSend(
                socket,
                frame('error', {
                  code: 'BAD_FRAME',
                  message: 'knockId and decision required',
                }),
              );
              break;
            }
            const [existing] = await db
              .select({
                id: bureauKnocks.id,
                owner_id: bureauKnocks.owner_id,
                visitor_id: bureauKnocks.visitor_id,
                room_id: bureauKnocks.room_id,
                status: bureauKnocks.status,
              })
              .from(bureauKnocks)
              .where(
                and(eq(bureauKnocks.id, knockId), eq(bureauKnocks.org_id, orgId)),
              )
              .limit(1);
            if (!existing) {
              safeSend(
                socket,
                frame('error', { code: 'NOT_FOUND', message: 'Knock not found' }),
              );
              break;
            }
            if (existing.owner_id !== userId) {
              safeSend(
                socket,
                frame('error', {
                  code: 'FORBIDDEN',
                  message: 'Only the room owner can resolve this knock',
                }),
              );
              break;
            }
            if (existing.status !== 'pending') {
              safeSend(
                socket,
                frame('error', {
                  code: 'BAD_REQUEST',
                  message: `Knock is already resolved (status=${existing.status})`,
                }),
              );
              break;
            }
            const decisionMap: Record<typeof decision, KnockResolution> = {
              admit: 'admitted',
              defer: 'deferred',
              decline: 'declined',
            };
            const nextStatus = decisionMap[decision];
            const resolvedAt = new Date();
            await db
              .update(bureauKnocks)
              .set({ status: nextStatus, resolved_at: resolvedAt })
              .where(
                and(eq(bureauKnocks.id, knockId), eq(bureauKnocks.org_id, orgId)),
              );

            await publishUser(
              existing.visitor_id,
              frame('knock_resolved', { knockId, decision: nextStatus }),
            );
            emitKnockResolved(orgId, userId, {
              knock: { id: knockId, status: nextStatus },
              room: { id: existing.room_id },
              visitor: { id: existing.visitor_id },
              owner: { id: existing.owner_id },
              resolved_at: resolvedAt.toISOString(),
              actor: { id: userId },
              org: { id: orgId },
            }).catch(() => {
              /* fire-and-forget */
            });
            break;
          }

          // ──────────────────────────────────────────────
          case 'location_update': {
            // The location is stored exactly as sent, because presence
            // matching (presence-here, the URL-surface huddle check)
            // compares it with the user's own location.href. Only the
            // Bring relay below depends on it being a suite page, and that
            // relays the same-origin path, never the raw URL.
            const url = typeof msg.url === 'string' && msg.url.length > 0 ? msg.url : null;
            const navPath = toSuiteNavPath(url);
            const app = typeof msg.app === 'string' ? msg.app : null;
            const label = typeof msg.label === 'string' ? msg.label : undefined;
            const surfaceId =
              typeof msg.surfaceId === 'string' && msg.surfaceId.length <= 64
                ? msg.surfaceId
                : null;
            if (!url || !app) break;
            client.locationUrl = url;
            client.locationApp = app;
            client.locationLabel = label ?? null;
            await presence.updateLocation(
              fastify.redis,
              client.sessionId,
              url,
              app,
              label ?? null,
              surfaceId,
            );
            if (client.floorId) {
              await publishFloor(
                client.floorId,
                frame('presence_delta', {
                  userId,
                  location: { url, app, label: label ?? null },
                }),
              );
            }
            // Bring: if this user is leading a follow-along, push the new
            // location to every active follower so they navigate along, and
            // mirror it into the resume target so a follower who reconnects
            // mid-tour (a cross-app reload) catches up to where the leader is
            // now rather than where the bring started.
            // Followers are re-checked against the leader's org on every
            // move, so a follow recorded under an earlier rule (or by a
            // user who has since left the org) never receives the location.
            const storedFollowers = navPath
              ? await getFollowers(fastify.redis, orgId, userId)
              : [];
            const bringFollowers =
              storedFollowers.length > 0
                ? await filterActiveOrgMembers(orgId, storedFollowers)
                : [];
            if (bringFollowers.length > 0 && navPath) {
              await setBringTarget(fastify.redis, orgId, userId, {
                url: navPath,
                app,
                label: label ?? undefined,
                leaderName: displayName,
              });
              const navPayload = frame('bring_navigate', {
                leaderId: userId,
                url: navPath,
                app,
                label: label ?? null,
              });
              await Promise.all(
                bringFollowers.map((f) => publishUser(f, navPayload)),
              );
            }
            break;
          }

          // ──────────────────────────────────────────────
          // Surface-huddle ring response (presence-and-immediate-interaction).
          // The recipient's RingHandler sends { ring_token, decision } after
          // ──────────────────────────────────────────────
          // Room text chat (0187). One chat room per socket at a time —
          // the widget joins whatever room/surface the user is on.
          // Joining records participation (which later entitles the user
          // to recover the thread from the Bureau app) and returns the
          // recent unexpired transcript.
          case 'chat_join': {
            const roomKey = typeof msg.roomKey === 'string' ? msg.roomKey : null;
            if (!roomKey || !chat.ROOM_KEY_RE.test(roomKey)) {
              safeSend(socket, frame('error', { code: 'BAD_CHAT_ROOM' }));
              break;
            }
            const app = typeof msg.app === 'string' ? msg.app.slice(0, 40) : null;
            // The key is client-chosen, so check it the same way as the
            // huddle mint: room access for a spatial room, presence plus the
            // owning app's read rule for a page (services/surface-access).
            const chatAccess = await checkChatRoomAccess(
              fastify.redis,
              { id: userId, org_id: orgId, role: userRole, is_superuser: isSuperuser },
              roomKey,
              app,
            );
            if (!chatAccess.ok) {
              safeSend(socket, frame('error', { code: 'CHAT_FORBIDDEN', reason: chatAccess.code }));
              break;
            }
            if (client.chatRoomKey && client.chatRoomKey !== roomKey) {
              const oldChan = chatChannel(orgId, client.chatRoomKey);
              if (client.channels.has(oldChan)) {
                await subscriber.unsubscribe(oldChan);
                client.channels.delete(oldChan);
              }
            }
            const chan = chatChannel(orgId, roomKey);
            if (!client.channels.has(chan)) {
              await subscriber.subscribe(chan);
              client.channels.add(chan);
            }
            client.chatRoomKey = roomKey;
            const label = typeof msg.label === 'string' ? msg.label.slice(0, 300) : null;
            await chat.upsertRoom(orgId, roomKey, label, app);
            await chat.recordParticipant(orgId, roomKey, userId);
            const recent = await chat.listRecentMessages(orgId, roomKey, 50);
            safeSend(
              socket,
              frame('chat_joined', { room_key: roomKey, messages: recent }),
            );
            break;
          }

          case 'chat_leave': {
            if (client.chatRoomKey) {
              const chan = chatChannel(orgId, client.chatRoomKey);
              if (client.channels.has(chan)) {
                await subscriber.unsubscribe(chan);
                client.channels.delete(chan);
              }
              client.chatRoomKey = null;
            }
            break;
          }

          case 'chat_send': {
            const roomKey = typeof msg.roomKey === 'string' ? msg.roomKey : null;
            const body = typeof msg.body === 'string' ? msg.body.trim() : '';
            // Must have joined the room this socket claims to post to —
            // joining is what proved presence and recorded participation.
            if (!roomKey || roomKey !== client.chatRoomKey) {
              safeSend(socket, frame('error', { code: 'CHAT_NOT_JOINED' }));
              break;
            }
            if (!body || body.length > chat.MAX_BODY_LENGTH) {
              safeSend(socket, frame('error', { code: 'CHAT_BAD_BODY' }));
              break;
            }
            const message = await chat.insertMessage(
              orgId,
              roomKey,
              userId,
              displayName,
              body,
            );
            // Fan out to every subscribed socket (sender included — the
            // echo doubles as delivery confirmation).
            await publishChatEvent(
              fastify.redis,
              orgId,
              roomKey,
              frame('chat_message', { room_key: roomKey, message }),
            );
            break;
          }

          // accept / decline / auto-decline. We validate the token against
          // the short-lived Redis record written by ring.service.ts (one-shot:
          // the first respond consumes it) and forward `ring_responded` to
          // the original caller so their UI can close the outgoing-ring state.
          case 'ring_respond': {
            const ringToken =
              typeof msg.ring_token === 'string' ? msg.ring_token : null;
            const decision =
              msg.decision === 'accept' ||
              msg.decision === 'decline' ||
              msg.decision === 'auto_decline'
                ? msg.decision
                : null;
            if (!ringToken || !decision) {
              safeSend(
                socket,
                frame('error', {
                  code: 'BAD_FRAME',
                  message: 'ring_token and decision required',
                }),
              );
              break;
            }
            const record = await takeRingRecord(fastify.redis, ringToken);
            // Unknown/expired token, or a token addressed to someone else:
            // ignore silently. The ring overlay auto-dismisses client-side,
            // and we must not leak whether a guessed token was real.
            if (!record || record.toUserId !== userId || record.orgId !== orgId) {
              break;
            }
            await publishUser(
              record.fromUserId,
              frame('ring_responded', {
                ring_token: ringToken,
                decision,
                by: { id: userId, name: displayName },
                surface_app: record.surfaceApp,
                surface_id: record.surfaceId,
              }),
            );
            break;
          }

          // ──────────────────────────────────────────────
          // Summon flow (§10 of the design doc, workstream 6).
          // The §8 trio: summon (start), summon_respond (recipient's
          // join/stay decision), summon_grant_access (§4.4 follow-up
          // after the access report).
          case 'summon': {
            // Recipients navigate here: only a same-origin suite path.
            const targetUrl = toSuiteNavPath(msg.targetUrl);
            const targetApp = typeof msg.app === 'string' ? msg.app : null;
            const targetLabel =
              typeof msg.label === 'string' ? msg.label : undefined;
            const lkRoomHint =
              typeof msg.lkRoomHint === 'string' ? msg.lkRoomHint : undefined;
            if (!targetUrl || !targetApp) {
              safeSend(
                socket,
                frame('error', {
                  code: 'BAD_FRAME',
                  message: 'summon requires targetUrl and app',
                }),
              );
              break;
            }

            const plan = await planSummon(fastify.redis, {
              orgId,
              summonerId: userId,
              targetUrl,
              targetApp,
              targetLabel,
              lkRoomHint,
            });
            if (!plan) {
              safeSend(
                socket,
                frame('error', {
                  code: 'BAD_REQUEST',
                  message:
                    'You are not currently in a Bureau room (summon disabled)',
                }),
              );
              break;
            }

            const summonId = await recordSummon({
              orgId,
              summonerId: userId,
              fromRoomId: plan.fromRoomId,
              targetUrl,
              targetApp,
              targetLabel,
              lkRoomHint,
              eligible: plan.eligibleRecipients,
              denied: plan.deniedRecipients,
            });

            await fanOutSummon({
              redis: fastify.redis,
              summonId,
              orgId,
              summonerId: userId,
              summonerName: displayName,
              targetUrl,
              targetApp,
              targetLabel,
              lkRoomHint,
              recipients: plan.eligibleRecipients,
              logger: fastify.log,
            });

            if (plan.deniedRecipients.length > 0) {
              await reportDenials({
                redis: fastify.redis,
                summonId,
                summonerId: userId,
                denied: plan.deniedRecipients,
                canShare: plan.canShare,
              });
            }

            safeSend(
              socket,
              frame('summon_ack', {
                summonId,
                accepted: true,
                eligibleCount: plan.eligibleRecipients.length,
                deniedCount: plan.deniedRecipients.length,
                canShare: plan.canShare,
              }),
            );
            break;
          }

          case 'summon_respond': {
            // The §8 contract has the recipient send { summonId, decision }
            // with decision = 'join' | 'stay'. The actual navigation is
            // performed client-side by the bureau-client SDK; the server
            // only needs to record the outcome on the audit row so the
            // §10 step 7 "summon_progress to the summoner" loop closes.
            const summonId =
              typeof msg.summonId === 'string' ? msg.summonId : null;
            const decision =
              msg.decision === 'join' || msg.decision === 'stay'
                ? msg.decision
                : null;
            if (!summonId || !decision) {
              safeSend(
                socket,
                frame('error', {
                  code: 'BAD_FRAME',
                  message: 'summonId and decision required',
                }),
              );
              break;
            }

            const [existing] = await db
              .select({
                id: bureauSummons.id,
                summoner_id: bureauSummons.summoner_id,
                recipients: bureauSummons.recipients,
              })
              .from(bureauSummons)
              .where(
                and(
                  eq(bureauSummons.id, summonId),
                  eq(bureauSummons.org_id, orgId),
                ),
              )
              .limit(1);
            if (!existing) {
              safeSend(
                socket,
                frame('error', {
                  code: 'NOT_FOUND',
                  message: 'Summon not found',
                }),
              );
              break;
            }

            type RecipientRow = {
              userId: string;
              name?: string | null;
              outcome:
                | 'pending'
                | 'joined'
                | 'declined'
                | 'no_access'
                | 'granted'
                | 'timed_out';
              reason?: string | null;
            };
            const recipients: RecipientRow[] = Array.isArray(existing.recipients)
              ? (existing.recipients as RecipientRow[])
              : [];
            const me = recipients.find((r) => r.userId === userId);
            if (!me) {
              safeSend(
                socket,
                frame('error', {
                  code: 'FORBIDDEN',
                  message: 'You are not a recipient of this summon',
                }),
              );
              break;
            }
            // Only progress out of `pending` — terminal states stick.
            // The update is a single atomic SQL statement that rewrites ONLY
            // this user's entry inside the recipients JSONB array. The old
            // read-modify-write (select → mutate in JS → write whole array)
            // lost updates when two recipients responded concurrently: the
            // second write clobbered the first one's outcome.
            let latestRecipients: RecipientRow[] = recipients;
            if (me.outcome === 'pending') {
              const nextOutcome = decision === 'join' ? 'joined' : 'declined';
              const result = (await db.execute(sql`
                UPDATE bureau_summons
                SET recipients = (
                  SELECT COALESCE(
                    jsonb_agg(
                      CASE
                        WHEN elem->>'userId' = ${userId}
                         AND elem->>'outcome' = 'pending'
                        THEN jsonb_set(elem, '{outcome}', to_jsonb(${nextOutcome}::text))
                        ELSE elem
                      END
                      ORDER BY idx
                    ),
                    '[]'::jsonb
                  )
                  FROM jsonb_array_elements(recipients) WITH ORDINALITY AS t(elem, idx)
                )
                WHERE id = ${summonId} AND org_id = ${orgId}
                RETURNING recipients
              `)) as unknown;
              const rows = Array.isArray(result)
                ? (result as Array<{ recipients: unknown }>)
                : ((result as { rows?: Array<{ recipients: unknown }> }).rows ?? []);
              const returned = rows[0]?.recipients;
              if (Array.isArray(returned)) {
                latestRecipients = returned as RecipientRow[];
              }
            }

            // Send a fresh summon_progress to the summoner so the UI can
            // tick its "joined / total" counter.
            const joined = latestRecipients.filter(
              (r) => r.outcome === 'joined' || r.outcome === 'granted',
            ).length;
            const total = latestRecipients.length;
            await publishUser(
              existing.summoner_id,
              frame('summon_progress', {
                summonId,
                joined,
                total,
              }),
            );
            safeSend(
              socket,
              frame('summon_ack', {
                summonId,
                accepted: true,
                decision:
                  latestRecipients.find((r) => r.userId === userId)?.outcome ??
                  me.outcome,
              }),
            );
            break;
          }

          case 'summon_grant_access': {
            const summonId =
              typeof msg.summonId === 'string' ? msg.summonId : null;
            const userIds = Array.isArray(msg.userIds)
              ? (msg.userIds as unknown[]).filter(
                  (u): u is string => typeof u === 'string',
                )
              : [];
            if (!summonId || userIds.length === 0) {
              safeSend(
                socket,
                frame('error', {
                  code: 'BAD_FRAME',
                  message: 'summonId and userIds required',
                }),
              );
              break;
            }
            const result = await grantAccessAndSummon({
              redis: fastify.redis,
              summonId,
              summonerId: userId,
              summonerName: displayName,
              userIds,
              logger: fastify.log,
            });
            safeSend(
              socket,
              frame('summon_ack', {
                summonId,
                accepted: true,
                granted: result.granted,
                missing: result.missing,
              }),
            );
            break;
          }

          // ──────────────────────────────────────────────
          // Bring (follow-the-leader). The leader pulls co-located users along
          // as they navigate, until either side cancels. Org admins/owners (and
          // SuperUsers) auto-grant; everyone else sends a request the follower
          // accepts. Live state in Redis (lib/bring-state.ts); navigation is
          // fanned out from the leader's location_update above.
          // ──────────────────────────────────────────────
          case 'bring_start': {
            const requestedIds = Array.isArray(msg.followerIds)
              ? (msg.followerIds.filter((x) => typeof x === 'string') as string[]).slice(0, 50)
              : [];
            // Followers navigate wherever the leader points, so the URL is
            // only ever a same-origin suite path.
            const url = toSuiteNavPath(typeof msg.url === 'string' ? msg.url : client.locationUrl);
            const app = typeof msg.app === 'string' ? msg.app : client.locationApp;
            const label =
              typeof msg.label === 'string' ? msg.label : client.locationLabel ?? undefined;
            if (requestedIds.length === 0 || !url || !app) {
              safeSend(socket, frame('bring_started', { granted: [], requested: [], following: 0 }));
              break;
            }
            // Only members of the leader's org can be brought; everyone else
            // is dropped silently (same rule as ring.routes.ts). This also
            // makes the admin check below apply to an org both people share.
            const followerIds = await filterActiveOrgMembers(
              orgId,
              requestedIds.filter((id) => id !== userId),
            );
            // Consent model (§ Bring): a plain "Bring…" always *asks* — even for
            // an admin — exactly like Invite, so people can decline. Only the
            // right-click "force" path auto-grants, and only for an admin/owner/
            // SuperUser (the client sends `force`; the server is the authority).
            const force = msg.force === true;
            const isAdmin =
              isSuperuser || userRole === 'owner' || userRole === 'admin';
            const autoGrant = isAdmin && force;
            // Seed the resume target up front so a follower who accepts (or who
            // reconnects mid-tour) can be caught up to the leader's location.
            await setBringTarget(fastify.redis, orgId, userId, {
              url,
              app,
              label: label ?? undefined,
              leaderName: displayName,
            });
            const granted: string[] = [];
            const requested: string[] = [];
            for (const followerId of followerIds) {
              if (followerId === userId) continue;
              if (autoGrant) {
                await startFollow(fastify.redis, orgId, userId, followerId);
                await publishUser(
                  followerId,
                  frame('bring_begin', {
                    leaderId: userId,
                    leaderName: displayName,
                    url,
                    app,
                    label,
                    forced: true,
                  }),
                );
                granted.push(followerId);
              } else {
                const requestId = nanoid(16);
                await createRequest(fastify.redis, {
                  requestId,
                  orgId,
                  leaderId: userId,
                  leaderName: displayName,
                  followerId,
                  url,
                  app,
                  label: label ?? undefined,
                });
                await publishUser(
                  followerId,
                  frame('bring_request', {
                    requestId,
                    leaderId: userId,
                    leaderName: displayName,
                    url,
                    app,
                    label,
                  }),
                );
                requested.push(followerId);
              }
            }
            const following = await getFollowers(fastify.redis, orgId, userId);
            safeSend(
              socket,
              frame('bring_started', {
                granted,
                requested,
                following: following.length,
              }),
            );
            break;
          }

          case 'bring_respond': {
            const requestId = typeof msg.requestId === 'string' ? msg.requestId : null;
            const decision =
              msg.decision === 'accept' || msg.decision === 'decline' ? msg.decision : null;
            if (!requestId || !decision) break;
            const req = await takeRequest(fastify.redis, requestId);
            // Expired, already consumed, or addressed to someone else.
            if (!req || req.followerId !== userId || req.orgId !== orgId) break;
            if (decision === 'accept') {
              const count = await startFollow(fastify.redis, orgId, req.leaderId, userId);
              // Prefer the leader's LIVE location — they may have moved during
              // the (up to 90s) the request was pending — and fall back to the
              // snapshot captured at request time. Either way the next
              // bring_navigate catches the follower up if the leader moves again.
              const live = await getBringTarget(fastify.redis, orgId, req.leaderId);
              await publishUser(
                userId,
                frame('bring_begin', {
                  leaderId: req.leaderId,
                  leaderName: live?.leaderName ?? req.leaderName,
                  url: live?.url ?? req.url,
                  app: live?.app ?? req.app,
                  label: live?.label ?? req.label,
                }),
              );
              await publishUser(
                req.leaderId,
                frame('bring_progress', {
                  following: count,
                  joined: { id: userId, name: displayName },
                }),
              );
            } else {
              await publishUser(
                req.leaderId,
                frame('bring_declined', {
                  followerId: userId,
                  followerName: displayName,
                }),
              );
            }
            break;
          }

          case 'bring_cancel': {
            // Leader ends the whole session for everyone.
            const followers = await endLeaderBrings(fastify.redis, orgId, userId);
            await Promise.all(
              followers.map((f) =>
                publishUser(
                  f,
                  frame('bring_end', {
                    reason: 'leader_cancelled',
                    leaderName: displayName,
                  }),
                ),
              ),
            );
            safeSend(socket, frame('bring_ended', { reason: 'self' }));
            break;
          }

          case 'bring_leave': {
            // Follower opts out of being led.
            const leaderId = await getLeader(fastify.redis, orgId, userId);
            if (leaderId) {
              const count = await stopFollow(fastify.redis, orgId, leaderId, userId);
              await publishUser(
                leaderId,
                frame('bring_progress', {
                  following: count,
                  left: { id: userId, name: displayName },
                }),
              );
            }
            safeSend(socket, frame('bring_ended', { reason: 'self' }));
            break;
          }

          // ──────────────────────────────────────────────
          default: {
            safeSend(
              socket,
              frame('error', {
                code: 'UNKNOWN_TYPE',
                message: `Unknown message type: ${msg.type}`,
              }),
            );
            break;
          }
        }
      } catch (err) {
        fastify.log.error(
          { err, type: msg.type, userId, orgId },
          'Bureau WS handler error',
        );
        safeSend(
          socket,
          frame('error', {
            code: 'INTERNAL',
            message: 'Failed to process message',
          }),
        );
      }
    };

    // ── Connection close (graceful or not): tear down presence state,
    //    publish leave events, unsubscribe the per-socket subscriber.
    const cleanup = async () => {
      try {
        const finalRoomId = client.roomId;
        const finalFloorId = client.floorId;
        // endSession returns null when the HASH already lapsed; fall back to
        // the socket's own mirror so the leave events still go out.
        const final =
          (await presence.endSession(fastify.redis, client.sessionId)) ?? {
            userId,
            roomId: client.roomId,
            floorId: client.floorId,
          };
        if (final.roomId) {
          const leavePayload = frame('room_leave', {
            roomId: final.roomId,
            userId,
          });
          await publishRoom(final.roomId, leavePayload).catch(() => {
            /* best effort */
          });
          if (final.floorId) {
            await publishFloor(
              final.floorId,
              frame('presence_delta', { userId, roomId: null }),
            ).catch(() => {
              /* best effort */
            });
          }
          emitUserLeftRoom(orgId, userId, {
            room: { id: final.roomId, floor_id: final.floorId ?? null },
            user: { id: userId, name: displayName },
            session_duration_ms: client.roomEnteredAt
              ? Date.now() - client.roomEnteredAt
              : undefined,
            actor: { id: userId },
            org: { id: orgId },
          }).catch(() => {
            /* fire-and-forget */
          });
        }
        if (finalFloorId && !final.floorId) {
          // Edge: endSession returns the room's floor; if the socket only
          // ever did subscribe_floor without enter_room we still need to
          // signal departure on the floor channel.
          await publishFloor(
            finalFloorId,
            frame('presence_delta', { userId, roomId: null }),
          ).catch(() => {
            /* best effort */
          });
        }
        if (finalRoomId && !final.roomId) {
          // Same edge for the room channel — should not happen because
          // endSession also pulls roomId, but defensive.
        }
        await mirrorPresenceToShared(fastify.redis, userId, 'offline', {
          orgId,
          roomId: null,
        });
        // Bring: do NOT tear down the follow on socket close. A cross-app
        // navigation (the whole point of Bring) is a full page reload that
        // closes this socket and reopens a new one ~1-2s later — and a socket
        // close is indistinguishable from a real departure at this layer.
        // Tearing down here detached the follower on the very first hop. The
        // follow leases instead carry a short TTL that the owner's heartbeat
        // re-extends (touchBring): a reconnecting user resumes (see the connect
        // handler), while a genuinely-gone user stops heartbeating and is
        // reaped when the lease lapses — getFollowers() reconciles the leader
        // set on read, and a follower whose leader vanished self-ejects on its
        // next heartbeat.
      } catch (err) {
        fastify.log.warn({ err, userId }, 'Bureau WS cleanup partial failure');
      } finally {
        // Drain subscriptions and close the per-socket Redis connection.
        try {
          if (client.channels.size > 0) {
            await subscriber.unsubscribe(...client.channels);
          }
        } catch {
          /* ignore */
        }
        try {
          await subscriber.quit();
        } catch {
          /* ignore */
        }
      }
    };

    // The client may have gone during setup (presence session, subscribe,
    // bring resume). Its close event has already fired and the listeners
    // below would never run, so tear down the presence session and the
    // subscriber now.
    if (socket.readyState !== socket.OPEN) {
      void cleanup();
      return;
    }

    socket.on('close', () => {
      void cleanup();
    });
    socket.on('error', (err: Error) => {
      fastify.log.warn({ err, userId }, 'Bureau WS socket error');
      void cleanup();
    });

    // Swap the early buffering listener for the real handler, then replay
    // anything that arrived during setup — in arrival order, sequentially,
    // so e.g. subscribe_floor → enter_room keeps its semantics. (D-13.)
    socket.off('message', earlyMessageListener);
    socket.on('message', (raw: Buffer | string) => {
      void handleMessage(raw);
    });
    if (preInitFrames.length > 0) {
      const buffered = preInitFrames.splice(0);
      void (async () => {
        for (const raw of buffered) {
          await handleMessage(raw);
        }
      })();
    }
  });
}
