/**
 * Bond realtime WebSocket — the fanout half of lib/broadcast.ts (T1).
 *
 * Every deal mutation route publishes a typed DealEvent on the Redis channel
 * `bond:<pipelineId>`. This route subscribes a browser socket to one pipeline
 * room and forwards those events so a second person watching the same pipeline
 * board sees deals move/appear/disappear live instead of on next manual
 * refresh:
 *
 *   browser ── wss …/bond/ws ──▶ here ──▶ SUBSCRIBE bond:<pipelineId>
 *                                       ◀── deal events ◀── REST routes
 *
 * Protocol (client → server):
 *   { "type": "subscribe", "pipeline_id": "<uuid>" }
 *     Switches this socket's subscription to that pipeline (at most one per
 *     socket; the board shows one pipeline at a time). The caller must be
 *     an org viewer or higher (in every enforcement mode) and its role
 *     must hold bond.deal.list (as GET /deals requires); without it the
 *     socket is closed with 4003 PERMISSION_DENIED. Access to the pipeline is
 *     verified with the same getPipeline org check the REST routes use; a
 *     denied subscribe gets {type:'error', code:'FORBIDDEN'} and the
 *     previous subscription (if any) stays.
 *
 * Server → client: for org owners and admins, the DealEvent payloads
 * exactly as published (see lib/broadcast.ts). Own-only roles (member,
 * viewer; lib/own-only.ts) get { "type": "bond.deal.changed",
 * "pipeline_id": ... } instead, with no deal id, stage or outcome. Plus:
 *   { "type": "subscribed", "pipeline_id": ... }   ack
 *   { "type": "error", "code": ..., "message": ... }
 *   { "type": "ping" } every 25s — keeps idle-socket-recycling proxies
 *     (Railway's edge) from killing the connection.
 *
 * Read-only fanout by design: this socket never mutates anything. All writes
 * still go through the authenticated REST routes.
 */
import type { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { z } from 'zod';
import { env } from '../env.js';
import { socketPermitted } from '@bigbluebam/permissions';
import { requireAuth } from '../plugins/auth.js';
import { resolverConfig } from '../plugins/permissions.js';
import { getPipeline } from '../services/pipeline.service.js';
import { ownOnlyOwnerId } from '../lib/own-only.js';

const subscribeSchema = z.object({
  type: z.literal('subscribe'),
  pipeline_id: z.string().uuid(),
});

const PING_INTERVAL_MS = 25_000;

/**
 * The frame an own-only role gets for a published DealEvent: the pipeline
 * and a generic type, without the deal id, stage or outcome.
 */
export function redactForOwnOnly(message: string): string {
  let pipelineId: unknown;
  try {
    pipelineId = (JSON.parse(message) as { pipeline_id?: unknown }).pipeline_id;
  } catch {
    pipelineId = undefined;
  }
  return JSON.stringify({
    type: 'bond.deal.changed',
    pipeline_id: typeof pipelineId === 'string' ? pipelineId : null,
  });
}

export default async function wsRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/ws',
    { websocket: true, preHandler: [requireAuth] },
    (socket, request) => {
      const user = request.user!;

      // Per-socket Redis subscriber: sub-mode connections can't multiplex
      // normal commands, so the shared fastify.redis can't be reused here.
      const subscriber = new Redis(env.REDIS_URL, {
        maxRetriesPerRequest: null,
        lazyConnect: true,
      });
      let subscribedPipeline: string | null = null;
      let closed = false;

      const send = (payload: unknown): void => {
        if (closed) return;
        try {
          socket.send(JSON.stringify(payload));
        } catch {
          /* socket mid-close — the close handler cleans up */
        }
      };

      // Own-only roles (lib/own-only.ts) read only their own deals, so they
      // get no colleague's deal id, stage or outcome: just "a deal on this
      // pipeline changed", enough for the board to refetch through the
      // filtered REST routes.
      const ownOnly = ownOnlyOwnerId(user) !== undefined;

      subscriber.on('message', (_channel: string, message: string) => {
        // Org owners and admins get the published DealEvent JSON verbatim.
        if (closed) return;
        try {
          socket.send(ownOnly ? redactForOwnOnly(message) : message);
        } catch {
          /* ignore — close handler owns cleanup */
        }
      });

      const pingTimer = setInterval(() => send({ type: 'ping' }), PING_INTERVAL_MS);

      socket.on('message', (raw: Buffer | string) => {
        void (async () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(String(raw));
          } catch {
            send({ type: 'error', code: 'BAD_FRAME', message: 'Frames must be JSON' });
            return;
          }
          const sub = subscribeSchema.safeParse(parsed);
          if (!sub.success) {
            // Tolerate unknown frames (e.g. a client pong) silently.
            return;
          }
          const pipelineId = sub.data.pipeline_id;
          // The role must hold the deal read permission, as GET /deals
          // requires (requireCan('bond.deal.list')): the room streams deal
          // events. Refused: the socket closes with 4003.
          // An org viewer or higher in every enforcement mode, as the REST
          // route's requireOrgRole('viewer').
          const permitted = await socketPermitted(socket, resolverConfig(), {
            user_id: user.id,
            org_id: user.active_org_id ?? user.org_id,
            permission_id: 'bond.deal.list',
            route_path: '/ws',
            source: 'bond-api',
            api_key_scope: user.api_key_scope ?? null,
            min_role: 'viewer',
            role: user.role,
            is_superuser: user.is_superuser,
          });
          if (!permitted || closed) return;
          try {
            // Same org gate the REST routes use — getPipeline throws when the
            // pipeline is not in the caller's org. A socket may only ever
            // stream a pipeline its user could fetch.
            await getPipeline(pipelineId, user.org_id);
          } catch {
            send({
              type: 'error',
              code: 'FORBIDDEN',
              message: 'You do not have access to this pipeline',
            });
            return;
          }
          try {
            if (subscriber.status === 'wait') await subscriber.connect();
            if (subscribedPipeline) {
              await subscriber.unsubscribe(`bond:${subscribedPipeline}`);
            }
            await subscriber.subscribe(`bond:${pipelineId}`);
            subscribedPipeline = pipelineId;
            send({ type: 'subscribed', pipeline_id: pipelineId });
          } catch (err) {
            request.log.warn({ err, pipelineId }, 'bond ws: subscribe failed');
            send({ type: 'error', code: 'SUBSCRIBE_FAILED', message: 'Try again' });
          }
        })();
      });

      socket.on('close', () => {
        closed = true;
        clearInterval(pingTimer);
        subscriber.disconnect();
      });
      socket.on('error', () => {
        closed = true;
        clearInterval(pingTimer);
        subscriber.disconnect();
      });
    },
  );
}
