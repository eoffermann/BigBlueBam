/**
 * Who is opening a WebSocket on this service, resolved with the same org
 * order as REST (#518): X-Org-Id (member only), then sessions.active_org_id
 * (Bam's switch-org), then the default membership, then the first
 * membership. A user with no membership is refused (users.org_id, the home
 * org, is not membership).
 *
 * The auth plugin's preHandler has already run on the upgrade (Fastify runs
 * it before @fastify/websocket hands over the socket). It authenticated a
 * device (bbs_) token, or recorded why it refused one (deviceAuthError,
 * wsRefusal) instead of replying, since a reply there would fail the
 * handshake with an HTTP status rather than a close code. A cookie session
 * is resolved here.
 *
 * startSocketRecheck re-validates an open device-token socket every
 * DEVICE_SOCKET_RECHECK_MS: the device session, and the org and role it
 * resolved to at the upgrade.
 *
 * Identical copy in every service whose socket handler resolves its own
 * identity (beacon-api, board-api, brief-api, bureau-api):
 * apps/<service>-api/src/lib/socket-identity.ts
 */
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import type { WebSocket } from '@fastify/websocket';
import { eq } from 'drizzle-orm';
import {
  DEVICE_SOCKET_RECHECK_MS,
  WS_CLOSE,
  WS_REASON_NOT_A_MEMBER,
  WS_REASON_ROLE_CHANGED,
  WS_REASON_UNAUTHORIZED,
} from '@bigbluebam/shared';
import { db } from '../db/index.js';
import { sessions, users } from '../db/schema/index.js';
import { authenticateDeviceToken } from './device-auth.js';
import { OrgMembershipError, getRequestedOrgId, resolveOrgContext } from '../plugins/auth.js';

export interface SocketUser {
  userId: string;
  orgId: string;
  /** The user's role in orgId. */
  role: string;
  displayName: string;
  isSuperuser: boolean;
  /** Set when a device token opened the socket; the recheck re-validates it. */
  deviceToken: string | null;
}

export type SocketIdentity = ({ ok: true } & SocketUser) | SocketRefusal;

export interface SocketRefusal {
  ok: false;
  code: number;
  reason: string;
}

const INVALID_SESSION = 'Invalid or expired session';

interface CookieRow {
  session: { id: string; expires_at: Date | string; active_org_id: string | null };
  user: { id: string; org_id: string; display_name: string; is_active: boolean; is_superuser: boolean };
}

async function loadCookieSession(sessionId: string): Promise<CookieRow | null> {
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
  if (!row || new Date(row.session.expires_at) <= new Date() || !row.user.is_active) return null;
  return row;
}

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

  const row = await loadCookieSession(sessionId);
  if (!row) return { ok: false, code: WS_CLOSE.UNAUTHORIZED, reason: INVALID_SESSION };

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

/**
 * Re-validate an open device-token socket. Returns a refusal when the device
 * session is gone (4001 with the device reason), when the user is no longer
 * a member of the socket's org or the org would now resolve differently
 * (4003 NOT_A_MEMBER, final), or when the user's role in it changed (4012
 * RECONNECT with reason ROLE_CHANGED, so the client reconnects with fresh
 * rights). Null when the socket may stay open.
 */
export async function recheckSocketIdentity(
  request: FastifyRequest,
  current: SocketUser & { deviceToken: string },
): Promise<SocketRefusal | null> {
  const device = await authenticateDeviceToken(current.deviceToken);
  if (!device.ok) return { ok: false, code: WS_CLOSE.UNAUTHORIZED, reason: device.code };

  let ctx: { activeOrgId: string; activeRole: string };
  try {
    ctx = await resolveOrgContext(
      device.user.id,
      device.user.org_id,
      getRequestedOrgId(request),
      device.activeOrgId,
    );
  } catch (err) {
    if (err instanceof OrgMembershipError) {
      return { ok: false, code: WS_CLOSE.NOT_A_MEMBER, reason: WS_REASON_NOT_A_MEMBER };
    }
    throw err;
  }
  if (ctx.activeOrgId !== current.orgId) {
    return { ok: false, code: WS_CLOSE.NOT_A_MEMBER, reason: WS_REASON_NOT_A_MEMBER };
  }
  if (ctx.activeRole !== current.role) {
    return { ok: false, code: WS_CLOSE.RECONNECT, reason: WS_REASON_ROLE_CHANGED };
  }
  return null;
}

/**
 * For a device-token socket, re-check every DEVICE_SOCKET_RECHECK_MS and
 * close it with the refusal once recheckSocketIdentity returns one, so a
 * signed-out or revoked device, or one that lost its membership or role,
 * loses its live sockets. Cookie sockets are not re-checked (as before #518:
 * Bam's switch-org rotates the cookie, and the web clients treat 4001 as
 * final). Returns the function that stops the timer (call it on close and
 * error).
 */
export function startSocketRecheck(
  socket: WebSocket,
  request: FastifyRequest,
  current: SocketUser,
  log: FastifyBaseLogger,
): () => void {
  const { deviceToken } = current;
  if (!deviceToken) return () => {};
  const timer = setInterval(() => {
    // A closing socket's 'close' event can lag its close frame; stop here
    // rather than keep re-checking it.
    if (socket.readyState !== socket.OPEN) {
      clearInterval(timer);
      return;
    }
    recheckSocketIdentity(request, { ...current, deviceToken })
      .then((refusal) => {
        if (!refusal) return;
        clearInterval(timer);
        socket.close(refusal.code, refusal.reason);
      })
      .catch((err) => log.warn({ err }, 'socket identity recheck failed'));
  }, DEVICE_SOCKET_RECHECK_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
