/**
 * Who is opening a WebSocket on this service, resolved with the same org
 * order as REST (#518): X-Org-Id (member only), then sessions.active_org_id
 * (Bam's switch-org), then the default membership, then the first
 * membership, then users.org_id.
 *
 * The auth plugin's preHandler has already run on the upgrade (Fastify runs
 * it before @fastify/websocket hands over the socket). It authenticated a
 * device (bbs_) token, or recorded why it refused one (deviceAuthError,
 * wsRefusal) instead of replying, since a reply there would fail the
 * handshake with an HTTP status rather than a close code. A cookie session
 * is resolved here.
 *
 * Identical copy in every service whose socket handler resolves its own
 * identity (beacon-api, board-api, brief-api, bureau-api):
 * apps/<service>-api/src/lib/socket-identity.ts
 */
import type { FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { WS_CLOSE, WS_REASON_NOT_A_MEMBER, WS_REASON_UNAUTHORIZED } from '@bigbluebam/shared';
import { db } from '../db/index.js';
import { sessions, users } from '../db/schema/index.js';
import { OrgMembershipError, getRequestedOrgId, resolveOrgContext } from '../plugins/auth.js';

export type SocketIdentity =
  | {
      ok: true;
      userId: string;
      orgId: string;
      /** The user's role in orgId. */
      role: string;
      displayName: string;
      isSuperuser: boolean;
      /** Set when a device token opened the socket; the handler re-checks it. */
      deviceToken: string | null;
    }
  | { ok: false; code: number; reason: string };

export async function resolveSocketIdentity(request: FastifyRequest): Promise<SocketIdentity> {
  if (request.wsRefusal) return { ok: false, ...request.wsRefusal };

  if (request.user && request.deviceToken) {
    return {
      ok: true,
      userId: request.user.id,
      orgId: request.user.org_id,
      role: request.user.role,
      displayName: request.user.display_name,
      isSuperuser: request.user.is_superuser,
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
      session: {
        id: sessions.id,
        expires_at: sessions.expires_at,
        active_org_id: sessions.active_org_id,
      },
      user: {
        id: users.id,
        org_id: users.org_id,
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
    );
    return {
      ok: true,
      userId: row.user.id,
      orgId: ctx.activeOrgId,
      role: ctx.activeRole,
      displayName: row.user.display_name,
      isSuperuser: row.user.is_superuser,
      deviceToken: null,
    };
  } catch (err) {
    if (err instanceof OrgMembershipError) {
      return { ok: false, code: WS_CLOSE.NOT_A_MEMBER, reason: WS_REASON_NOT_A_MEMBER };
    }
    throw err;
  }
}
