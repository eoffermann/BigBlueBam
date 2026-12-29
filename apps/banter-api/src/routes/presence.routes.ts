import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { BANTER_PRESENCE_STATUSES } from '@bigbluebam/shared';
import { requireAuth, requireScope } from '../plugins/auth.js';
import { requireChannelMember } from '../middleware/channel-auth.js';
import {
  getPresenceView,
  getPresenceViews,
  listChannelPresence,
  setExplicitPresence,
  sharingOrgWith,
  touchActivity,
} from '../services/presence.service.js';

export const presenceUpdateSchema = z
  .object({
    status: z.enum(BANTER_PRESENCE_STATUSES as [string, ...string[]]).optional(),
    in_call_channel_id: z.string().uuid().nullable().optional(),
    custom_status_text: z.string().max(200).nullable().optional(),
    custom_status_emoji: z.string().max(10).nullable().optional(),
  })
  .strict();

export type PresenceUpdate = z.infer<typeof presenceUpdateSchema>;

/**
 * Apply a presence update from the REST route or the WebSocket
 * `presence.update` frame. No status and no custom-status fields means a
 * heartbeat: it records activity and never changes an explicit status.
 */
export async function applyPresenceUpdate(userId: string, body: PresenceUpdate) {
  const explicit =
    body.status !== undefined ||
    body.custom_status_text !== undefined ||
    body.custom_status_emoji !== undefined;
  if (!explicit) {
    await touchActivity(userId);
    return getPresenceView(userId);
  }
  return setExplicitPresence(userId, body as Parameters<typeof setExplicitPresence>[1]);
}

const MAX_BULK_IDS = 200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function presenceRoutes(fastify: FastifyInstance) {
  // GET /v1/me/presence: the caller's effective presence.
  fastify.get('/v1/me/presence', { preHandler: [requireAuth] }, async (request, reply) => {
    return reply.send({ data: await getPresenceView(request.user!.id) });
  });

  // POST /v1/me/presence: set an explicit status / custom status, or (empty
  // body) a heartbeat that only records activity.
  fastify.post(
    '/v1/me/presence',
    { preHandler: [requireAuth, requireScope('read_write')] },
    async (request, reply) => {
      const parsed = presenceUpdateSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid presence update',
            details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), issue: i.message })),
            request_id: request.id,
          },
        });
      }
      return reply.send({ data: await applyPresenceUpdate(request.user!.id, parsed.data) });
    },
  );

  // GET /v1/users/presence?ids=a,b,c (up to 200): effective presence for
  // member lists and the people directory. Unknown ids are omitted.
  fastify.get('/v1/users/presence', { preHandler: [requireAuth] }, async (request, reply) => {
    const raw = (request.query as { ids?: unknown }).ids;
    const ids = (typeof raw === 'string' ? raw.split(',') : [])
      .map((s) => s.trim())
      .filter((s) => UUID_RE.test(s));
    if (ids.length > MAX_BULK_IDS) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: `At most ${MAX_BULK_IDS} ids`,
          details: [{ field: 'ids', issue: 'too_many' }],
          request_id: request.id,
        },
      });
    }
    // Only people who share an org with the caller.
    const visible = await sharingOrgWith(request.user!.id, [...new Set(ids)]);
    const views = await getPresenceViews(visible);
    return reply.send({ data: [...views.values()] });
  });

  // GET /v1/channels/:id/presence: channel members who are not offline.
  fastify.get(
    '/v1/channels/:id/presence',
    { preHandler: [requireAuth, requireChannelMember] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      return reply.send({ data: await listChannelPresence(id) });
    },
  );
}
