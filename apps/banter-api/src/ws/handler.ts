import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from '@fastify/websocket';
import {
  DEVICE_SOCKET_RECHECK_MS,
  WS_CLOSE,
  WS_EARLY_FRAME_LIMIT,
  WS_REASON_NOT_A_MEMBER,
  WS_REASON_UNAUTHORIZED,
} from '@bigbluebam/shared';
import { authenticateDeviceToken } from '../lib/device-auth.js';
import Redis from 'ioredis';
import { eq, and } from 'drizzle-orm';
import { db } from '../db/index.js';
import { sessions, users, banterChannelMemberships, banterChannels } from '../db/schema/index.js';
import { env } from '../env.js';
import { OrgMembershipError, getRequestedOrgId, resolveOrgContext } from '../plugins/auth.js';
import { applyPresenceUpdate, presenceUpdateSchema } from '../routes/presence.routes.js';
import { touchActivity } from '../services/presence.service.js';

interface ConnectedClient {
  ws: WebSocket;
  userId: string;
  orgId: string;
  rooms: Set<string>;
}

const clients = new Map<WebSocket, ConnectedClient>();

function broadcastToRoom(room: string, message: string, excludeWs?: WebSocket) {
  for (const [ws, client] of clients) {
    if (client.rooms.has(room) && ws !== excludeWs && ws.readyState === 1) {
      ws.send(message);
    }
  }
}

export default async function websocketHandler(fastify: FastifyInstance) {
  // Redis subscriber for PubSub
  const subscriber = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: 3,
    lazyConnect: true,
  });
  await subscriber.connect();

  await subscriber.subscribe('banter:events');

  subscriber.on('message', (_channel: string, message: string) => {
    try {
      const { room, event } = JSON.parse(message);
      const payload = JSON.stringify(event);
      broadcastToRoom(room, payload);
    } catch {
      fastify.log.error('Failed to parse PubSub message');
    }
  });

  fastify.addHook('onClose', async () => {
    await subscriber.quit();
  });

  fastify.get('/ws', { websocket: true }, async (socket, request) => {
    // Frames can arrive while the async auth below runs. Hold them (bounded)
    // and handle them in order once `connected` has been sent.
    const early: (Buffer | string)[] = [];
    let onFrame: ((raw: Buffer | string) => Promise<void>) | null = null;
    socket.on('message', (raw: Buffer | string) => {
      if (onFrame) {
        void onFrame(raw);
      } else if (early.length < WS_EARLY_FRAME_LIMIT) {
        early.push(raw);
      } else {
        // Too many frames before auth finished: same close as the rate limit.
        socket.close(WS_CLOSE.RATE_LIMITED, 'Rate limit exceeded');
      }
    });
    let recheck: ReturnType<typeof setInterval> | null = null;
    const forget = () => {
      clients.delete(socket);
      if (recheck) clearInterval(recheck);
      recheck = null;
    };
    socket.on('close', forget);
    socket.on('error', forget);

    const identity = await resolveSocketIdentity(request);
    if (!identity.ok) {
      socket.close(identity.code, identity.reason);
      return;
    }
    const { userId, orgId, displayName, deviceToken } = identity;
    // Opening a socket is activity (throttled; never throws).
    void touchActivity(userId);

    // A device-token socket re-validates its session, so a signed-out or
    // revoked device loses its live sockets within DEVICE_SOCKET_RECHECK_MS.
    if (deviceToken) {
      recheck = setInterval(() => {
        authenticateDeviceToken(deviceToken)
          .then((r) => {
            if (!r.ok) socket.close(WS_CLOSE.UNAUTHORIZED, r.code);
          })
          .catch((err) => fastify.log.warn({ err }, 'device socket recheck failed'));
      }, DEVICE_SOCKET_RECHECK_MS);
      recheck.unref?.();
    }

    // Auto-subscribe to personal and org rooms
    const defaultRooms = new Set([`banter:user:${userId}`, `banter:org:${orgId}`]);

    const client: ConnectedClient = {
      ws: socket,
      userId,
      orgId,
      rooms: defaultRooms,
    };
    clients.set(socket, client);

    // ── Per-connection message rate limiting ──
    // Allow up to 100 messages per 10-second window. If exceeded, close with 4029.
    let rateLimitCount = 0;
    let rateLimitWindowStart = Date.now();
    const RATE_LIMIT_WINDOW_MS = 10_000;
    const RATE_LIMIT_MAX = 100;

    // Send connected confirmation
    socket.send(
      JSON.stringify({
        type: 'connected',
        data: { user_id: userId, org_id: orgId },
        timestamp: new Date().toISOString(),
      }),
    );

    const handleFrame = async (raw: Buffer | string) => {
      try {
        // Rate limit check
        const now = Date.now();
        if (now - rateLimitWindowStart > RATE_LIMIT_WINDOW_MS) {
          rateLimitCount = 0;
          rateLimitWindowStart = now;
        }
        rateLimitCount++;
        if (rateLimitCount > RATE_LIMIT_MAX) {
          socket.close(4029, 'Rate limit exceeded');
          return;
        }

        const msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString());

        switch (msg.type) {
          case 'subscribe': {
            const room = msg.room as string;
            if (room?.startsWith('banter:channel:')) {
              const channelId = room.replace('banter:channel:', '');

              // Verify channel exists and belongs to the user's org
              const [channel] = await db
                .select({ id: banterChannels.id })
                .from(banterChannels)
                .where(
                  and(
                    eq(banterChannels.id, channelId),
                    eq(banterChannels.org_id, client.orgId),
                  ),
                )
                .limit(1);

              if (!channel) {
                socket.send(
                  JSON.stringify({
                    type: 'error',
                    data: { code: 'FORBIDDEN', message: 'Channel not found or access denied', room },
                    timestamp: new Date().toISOString(),
                  }),
                );
                break;
              }

              // Verify user is a member of the channel
              const [membership] = await db
                .select({ id: banterChannelMemberships.id })
                .from(banterChannelMemberships)
                .where(
                  and(
                    eq(banterChannelMemberships.channel_id, channelId),
                    eq(banterChannelMemberships.user_id, client.userId),
                  ),
                )
                .limit(1);

              if (!membership) {
                socket.send(
                  JSON.stringify({
                    type: 'error',
                    data: { code: 'FORBIDDEN', message: 'Not a member of this channel', room },
                    timestamp: new Date().toISOString(),
                  }),
                );
                break;
              }

              client.rooms.add(room);
              socket.send(
                JSON.stringify({
                  type: 'subscribed',
                  data: { room },
                  timestamp: new Date().toISOString(),
                }),
              );
            }
            break;
          }
          case 'unsubscribe': {
            const room = msg.room as string;
            if (room) {
              client.rooms.delete(room);
              socket.send(
                JSON.stringify({
                  type: 'unsubscribed',
                  data: { room },
                  timestamp: new Date().toISOString(),
                }),
              );
            }
            break;
          }
          case 'typing.start': {
            const channelId = msg.channel_id as string;
            if (channelId && client.rooms.has(`banter:channel:${channelId}`)) {
              const room = `banter:channel:${channelId}`;
              const payload = JSON.stringify({
                type: 'typing.start',
                data: {
                  channel_id: channelId,
                  user_id: userId,
                  display_name: displayName,
                },
                timestamp: new Date().toISOString(),
              });
              broadcastToRoom(room, payload, socket);

              // Set typing key in Redis with 5s TTL
              await fastify.redis.setex(`banter:typing:${channelId}:${userId}`, 5, '1');
            }
            void touchActivity(userId);
            break;
          }
          case 'presence.update': {
            // Same contract as POST /v1/me/presence: no status and no custom
            // status fields is a heartbeat (activity only).
            const { type: _t, ...fields } = msg as Record<string, unknown>;
            const parsed = presenceUpdateSchema.safeParse(fields);
            if (!parsed.success) {
              socket.send(
                JSON.stringify({
                  type: 'error',
                  data: { code: 'VALIDATION_ERROR', frame: 'presence.update' },
                  timestamp: new Date().toISOString(),
                }),
              );
              break;
            }
            await applyPresenceUpdate(userId, parsed.data);
            break;
          }
          case 'typing.stop': {
            const channelId = msg.channel_id as string;
            if (channelId && client.rooms.has(`banter:channel:${channelId}`)) {
              const room = `banter:channel:${channelId}`;
              const payload = JSON.stringify({
                type: 'typing.stop',
                data: {
                  channel_id: channelId,
                  user_id: userId,
                },
                timestamp: new Date().toISOString(),
              });
              broadcastToRoom(room, payload, socket);

              await fastify.redis.del(`banter:typing:${channelId}:${userId}`);
            }
            break;
          }
          case 'ping': {
            socket.send(JSON.stringify({ type: 'pong', timestamp: new Date().toISOString() }));
            break;
          }
          default:
            break;
        }
      } catch {
        fastify.log.warn('Invalid WebSocket message received');
      }
    };

    // Frames that arrived during auth, in order. Frames arriving meanwhile
    // keep queuing until the queue is drained; only then go live.
    while (early.length > 0) {
      const raw = early.shift();
      if (raw !== undefined) await handleFrame(raw);
    }
    onFrame = handleFrame;
  });
}

type SocketIdentity =
  | { ok: true; userId: string; orgId: string; displayName: string; deviceToken: string | null }
  | { ok: false; code: number; reason: string };

/**
 * Who is opening this socket. The auth plugin's preHandler has already run
 * on the upgrade: it authenticated a device (bbs_) token, or recorded why it
 * refused one (deviceAuthError, wsRefusal). A cookie session is resolved here
 * with the same org precedence as REST: X-Org-Id, then the session's active
 * org (switch-org), then the default membership.
 */
async function resolveSocketIdentity(request: FastifyRequest): Promise<SocketIdentity> {
  if (request.wsRefusal) return { ok: false, ...request.wsRefusal };

  if (request.user && request.deviceToken) {
    return {
      ok: true,
      userId: request.user.id,
      orgId: request.user.org_id,
      displayName: request.user.display_name,
      deviceToken: request.deviceToken,
    };
  }

  const sessionId = request.cookies?.session;
  if (!sessionId) {
    if (request.deviceAuthError) {
      return { ok: false, code: WS_CLOSE.UNAUTHORIZED, reason: request.deviceAuthError };
    }
    return { ok: false, code: WS_CLOSE.UNAUTHORIZED, reason: WS_REASON_UNAUTHORIZED };
  }

  const [row] = await db
    .select({
      session: sessions,
      user: {
        id: users.id,
        org_id: users.org_id,
        email: users.email,
        display_name: users.display_name,
        is_active: users.is_active,
        is_superuser: users.is_superuser,
      },
    })
    .from(sessions)
    .innerJoin(users, eq(sessions.user_id, users.id))
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!row || new Date(row.session.expires_at) <= new Date() || !row.user.is_active) {
    return { ok: false, code: WS_CLOSE.UNAUTHORIZED, reason: 'Invalid or expired session' };
  }

  try {
    const ctx = await resolveOrgContext(
      row.user.id,
      row.user.org_id,
      getRequestedOrgId(request),
      row.session.active_org_id ?? null,
      row.user.is_superuser,
    );
    return {
      ok: true,
      userId: row.user.id,
      orgId: ctx.activeOrgId,
      displayName: row.user.display_name,
      deviceToken: null,
    };
  } catch (err) {
    if (err instanceof OrgMembershipError) {
      return { ok: false, code: WS_CLOSE.NOT_A_MEMBER, reason: WS_REASON_NOT_A_MEMBER };
    }
    throw err;
  }
}
