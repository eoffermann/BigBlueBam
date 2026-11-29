/**
 * Internal endpoints for the platform-wide system_errors sink.
 *
 * Every satellite service runs the shared @bigbluebam/logging error
 * handler. The handler captures 5xxs and calls an optional recorder.
 * Satellites use the `httpSystemErrorRecorder` from @bigbluebam/logging
 * to POST here, so the SuperUser Console's Log Analysis tab can show
 * errors from anywhere in the platform, not just the main api.
 *
 * Two routes live here:
 *
 *   POST /internal/system-errors/record
 *     Server-to-server. INTERNAL_SERVICE_SECRET-gated. The satellites
 *     post here from inside the cluster — they have the shared secret.
 *
 *   POST /internal/system-errors/record-browser
 *     Browser-callable. Session-cookie auth (requireAuth). Used by the
 *     frontend SystemErrorReporter so any error a user actually SEES
 *     on the screen — including Bureau call.errorMessage, unhandled
 *     rejections, network failures — lands in the same table the
 *     SuperUser already monitors. Without this, the only signal is "the
 *     user reported a red label, please investigate", which is exactly
 *     the loop we want to close.
 *
 * Both routes write through writeSystemError in
 * services/system-errors.service.ts (#487), which clips every column to
 * its width, and both choose the `log` policy so a failed insert leaves a
 * warn line. The browser route additionally force-prefixes `service` with
 * `frontend/` so server-side `service` names (api/worker/etc.) can't be
 * spoofed from the browser.
 *
 * Mount prefix: /internal (routes register at the root because there's
 * no per-feature prefix here).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireInternalSecret } from '../lib/internal-secret.js';
import { requireAuth } from '../plugins/auth.js';
import { SYSTEM_ERROR_LIMITS, writeSystemError } from '../services/system-errors.service.js';

// Server-to-server auth is the shared guard in lib/internal-secret.ts (INTERNAL_SERVICE_SECRET,
// fails CLOSED when unset, direct private-network peers only). The helpdesk requireServiceAuth
// checks a different secret and is not the right gate for general satellite calls.

const MAX_MESSAGE_LEN = SYSTEM_ERROR_LIMITS.message;
const MAX_STACK_LEN = SYSTEM_ERROR_LIMITS.stack;
const MAX_ROUTE_LEN = SYSTEM_ERROR_LIMITS.route;

const recordSchema = z.object({
  service: z.string().min(1).max(40),
  request_id: z.string().max(80).nullable().optional(),
  user_id: z.string().uuid().nullable().optional(),
  org_id: z.string().uuid().nullable().optional(),
  method: z.string().max(10).nullable().optional(),
  route: z.string().max(MAX_ROUTE_LEN).nullable().optional(),
  status_code: z.number().int().min(100).max(599).nullable().optional(),
  error_code: z.string().max(80).nullable().optional(),
  message: z.string().min(1).max(MAX_MESSAGE_LEN),
  stack: z.string().max(MAX_STACK_LEN).nullable().optional(),
  payload: z.record(z.unknown()).default({}),
});

export default async function internalSystemErrorsRoutes(fastify: FastifyInstance) {
  // ── POST /internal/system-errors/record ─────────────────────────
  // Insert one row into system_errors on behalf of a satellite that
  // hit a 5xx. Fire-and-forget at the caller — we always return 204
  // so the caller's error path doesn't get blocked on our response.
  fastify.post(
    '/system-errors/record',
    { preHandler: [requireInternalSecret] },
    async (request, reply) => {
      const parsed = recordSchema.safeParse(request.body);
      if (!parsed.success) {
        // We accept this is best-effort logging; a bad payload should
        // not break the satellite's already-in-progress error response.
        // Log the validation issue locally and return 204 anyway.
        request.log.warn(
          { details: parsed.error.errors, body: request.body },
          'system-errors/record: invalid payload',
        );
        return reply.status(204).send();
      }
      // Logging must never throw back to the caller: a failed insert is a warn line, then 204.
      await writeSystemError(parsed.data, {
        policy: 'log',
        log: request.log,
        message: 'system-errors/record: insert failed',
      });
      return reply.status(204).send();
    },
  );

  // ── POST /internal/system-errors/record-browser ─────────────────
  // Browser-facing variant. The frontend SystemErrorReporter posts
  // here whenever anything user-visible goes wrong. Same shape as the
  // satellite route minus the fields a browser shouldn't pick (the
  // session is the source of truth for user_id / org_id, not the
  // payload — we ignore those if sent).
  fastify.post(
    '/system-errors/record-browser',
    {
      preHandler: [requireAuth],
      // Per-IP rate limit so a runaway browser tab can't flood the
      // table. 60 / minute is comfortably above any honest pattern
      // (panic-loop reporters typically include their own throttle).
      config: {
        rateLimit: {
          max: 60,
          timeWindow: 60_000,
        },
      },
    },
    async (request, reply) => {
      const parsed = browserRecordSchema.safeParse(request.body);
      if (!parsed.success) {
        request.log.warn(
          { details: parsed.error.errors },
          'system-errors/record-browser: invalid payload',
        );
        return reply.status(204).send();
      }
      const d = parsed.data;
      const user = request.user;
      // Force-prefix the service tag so a browser can't claim to be
      // (e.g.) `api` and pollute the SuperUser console's service
      // filter. Sources like `b3`, `banter`, `bureau-client` become
      // `frontend/b3`, `frontend/banter`, etc.
      await writeSystemError(
        {
          ...d,
          service: `frontend/${d.service}`,
          // Trust the session, not the payload, for these two.
          user_id: user?.id ?? null,
          org_id: user?.active_org_id ?? null,
        },
        { policy: 'log', log: request.log, message: 'system-errors/record-browser: insert failed' },
      );
      return reply.status(204).send();
    },
  );
}

const browserRecordSchema = z.object({
  // Forced through a `frontend/` prefix at insert time, so this is just
  // the app name (b3, banter, bureau, bureau-client, helpdesk, …).
  service: z.string().min(1).max(30),
  request_id: z.string().max(80).nullable().optional(),
  // user_id / org_id intentionally omitted — populated from the session.
  method: z.string().max(10).nullable().optional(),
  route: z.string().max(MAX_ROUTE_LEN).nullable().optional(),
  status_code: z.number().int().min(100).max(599).nullable().optional(),
  error_code: z.string().max(80).nullable().optional(),
  message: z.string().min(1).max(MAX_MESSAGE_LEN),
  stack: z.string().max(MAX_STACK_LEN).nullable().optional(),
  payload: z.record(z.unknown()).default({}),
});
