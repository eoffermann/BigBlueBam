/**
 * Device sessions: the Bearer credential for native (mobile) clients.
 *
 * A device token is `bbs_` + 43 base64url characters (32 random bytes). The
 * server stores only its SHA-256 hash, in `sessions.token_hash`, on a row with
 * `kind = 'device'`. Every service accepts it as `Authorization: Bearer bbs_…`.
 * The expiry slides: each authenticated request moves `expires_at` to
 * now + 30 days, at most once an hour. When a device row is deleted (sign-out,
 * device revoke, password change, admin sign-out-everywhere, user deletion), a
 * database trigger records the hash in `device_session_revocations`, so the
 * client gets SESSION_REVOKED rather than INVALID_TOKEN.
 *
 * Pure apart from Web Crypto (global in Node 22 and browsers), so it is safe
 * to export from @bigbluebam/shared.
 */

export const DEVICE_TOKEN_PREFIX = 'bbs_';
export const DEVICE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** expires_at is pushed forward at most once per this interval. */
export const DEVICE_SESSION_EXTEND_INTERVAL_MS = 60 * 60 * 1000;
/** Response header carrying the device session's current expiry (ISO 8601). */
export const SESSION_EXPIRES_HEADER = 'X-Session-Expires-At';

export const DEVICE_PLATFORMS = ['ios', 'android'] as const;
export type DevicePlatform = (typeof DEVICE_PLATFORMS)[number];

export type DeviceAuthErrorCode =
  | 'INVALID_TOKEN'
  | 'SESSION_EXPIRED'
  | 'SESSION_REVOKED'
  | 'ACCOUNT_DISABLED';

export const DEVICE_AUTH_ERROR_MESSAGES: Record<DeviceAuthErrorCode, string> = {
  INVALID_TOKEN: 'Invalid device token',
  SESSION_EXPIRED: 'Device session expired; sign in again',
  SESSION_REVOKED: 'Device session was signed out; sign in again',
  ACCOUNT_DISABLED: 'Account is disabled',
};

const TOKEN_BODY = /^[A-Za-z0-9_-]{43}$/;

/** True for anything shaped like a device token (prefix and length). */
export function isDeviceToken(token: string | null | undefined): boolean {
  if (!token || !token.startsWith(DEVICE_TOKEN_PREFIX)) return false;
  return TOKEN_BODY.test(token.slice(DEVICE_TOKEN_PREFIX.length));
}

function base64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A new device token: `bbs_` + 43 base64url characters (256 random bits). */
export function mintDeviceToken(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return DEVICE_TOKEN_PREFIX + base64url(bytes);
}

/** Lowercase hex SHA-256 of the full token; the only form the server stores. */
export async function hashDeviceToken(token: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function deviceSessionExpiry(now: Date): Date {
  return new Date(now.getTime() + DEVICE_SESSION_TTL_MS);
}

/**
 * The new expires_at if the sliding window should move now, else null.
 * The window moves once the stored expiry is more than one extend interval
 * behind now + TTL, i.e. at most once an hour per device.
 */
export function nextDeviceSessionExpiry(expiresAt: Date, now: Date): Date | null {
  const target = deviceSessionExpiry(now);
  return target.getTime() - expiresAt.getTime() >= DEVICE_SESSION_EXTEND_INTERVAL_MS ? target : null;
}

export interface DeviceSessionLookup {
  /** The live device session row for this hash, if any. */
  session: { expires_at: Date | string; user_is_active: boolean } | null;
  /** A revocation tombstone for this hash, if any. */
  revocation: { expires_at: Date | string } | null;
}

export type DeviceSessionVerdict = { ok: true } | { ok: false; code: DeviceAuthErrorCode };

/**
 * Decide what a device token lookup means. A revocation only reports
 * SESSION_REVOKED until the session would have expired anyway.
 */
export function classifyDeviceSession(lookup: DeviceSessionLookup, now: Date): DeviceSessionVerdict {
  const t = now.getTime();
  if (lookup.session) {
    if (new Date(lookup.session.expires_at).getTime() <= t) return { ok: false, code: 'SESSION_EXPIRED' };
    if (!lookup.session.user_is_active) return { ok: false, code: 'ACCOUNT_DISABLED' };
    return { ok: true };
  }
  if (lookup.revocation) {
    return new Date(lookup.revocation.expires_at).getTime() > t
      ? { ok: false, code: 'SESSION_REVOKED' }
      : { ok: false, code: 'SESSION_EXPIRED' };
  }
  return { ok: false, code: 'INVALID_TOKEN' };
}

/**
 * Rate-limit key for a request. A request carrying a device token is counted
 * per token (so a carrier NAT or a shared Cloudflare edge address does not
 * pool users); anything else per client IP. `hashHex` is a synchronous
 * SHA-256 hex digest supplied by the server (node:crypto).
 *
 * Because any caller can invent a well-formed token, per-token keys alone
 * would let one client bypass the per-IP limit with random tokens. Pair this
 * with DeviceAuthFailureLimiter, which caps failed device-token checks per IP.
 */
export function rateLimitKeyFor(
  authorization: string | undefined,
  ip: string,
  hashHex: (value: string) => string,
): string {
  if (authorization?.startsWith('Bearer ')) {
    const token = authorization.slice(7);
    if (isDeviceToken(token)) return `dev:${hashHex(token).slice(0, 32)}`;
  }
  return ip;
}

/**
 * In-memory, per-instance cap on failed device-token checks per client IP
 * (default 60 per minute), so invented tokens cannot be used to dodge the
 * per-IP rate limit or to load the database. Same per-instance scope as the
 * services' in-memory rate-limit store.
 */
export class DeviceAuthFailureLimiter {
  private readonly hits = new Map<string, { count: number; windowStart: number }>();

  constructor(
    private readonly max = 60,
    private readonly windowMs = 60_000,
  ) {}

  isBlocked(ip: string, now = Date.now()): boolean {
    const h = this.hits.get(ip);
    if (!h) return false;
    if (now - h.windowStart >= this.windowMs) {
      this.hits.delete(ip);
      return false;
    }
    return h.count >= this.max;
  }

  recordFailure(ip: string, now = Date.now()): void {
    const h = this.hits.get(ip);
    if (!h || now - h.windowStart >= this.windowMs) {
      this.hits.set(ip, { count: 1, windowStart: now });
    } else {
      h.count += 1;
    }
    if (this.hits.size > 10_000) {
      for (const [key, v] of this.hits) {
        if (now - v.windowStart >= this.windowMs) this.hits.delete(key);
      }
    }
  }
}

/**
 * WebSocket close codes shared by every socket (contract with the mobile
 * clients). 4001 carries a reason: one of the DeviceAuthErrorCode values, or
 * 'Unauthorized' when no credential was sent. 4003 is final ("not allowed
 * here") and its reason says why: NOT_A_MEMBER means the org is unavailable
 * and the mobile client falls back to the default org; PERMISSION_DENIED
 * means the user is in the org but its role lacks the permission this
 * socket needs (the read permission of the app), so the client shows a
 * permission message and stays in the org. 4012 (RECONNECT) asks the
 * client to reconnect now, e.g. with reason ROLE_CHANGED.
 */
export const WS_CLOSE = {
  UNAUTHORIZED: 4001,
  NOT_A_MEMBER: 4003,
  RECONNECT: 4012,
  RATE_LIMITED: 4029,
} as const;
export const WS_REASON_NOT_A_MEMBER = 'NOT_A_MEMBER';
/** 4003 reason when the role lacks the socket's permission in an org the user belongs to. */
export const WS_REASON_PERMISSION_DENIED = 'PERMISSION_DENIED';
export const WS_REASON_UNAUTHORIZED = 'Unauthorized';
/**
 * 4012 (RECONNECT) reason when the user's role in the socket's org changed
 * while it was open. The user still belongs to the org: reconnecting picks
 * up the new rights.
 */
export const WS_REASON_ROLE_CHANGED = 'ROLE_CHANGED';
/** How often a socket opened with a device token re-validates it. */
export const DEVICE_SOCKET_RECHECK_MS = 5 * 60 * 1000;
/** Client frames held while a socket is still authenticating. */
export const WS_EARLY_FRAME_LIMIT = 100;

/**
 * A refusal the auth plugin records for a WebSocket upgrade instead of
 * replying, so the socket handler can close with the contract code (an HTTP
 * reply from a preHandler would fail the handshake with no close code).
 */
export interface WsRefusal {
  code: number;
  reason: string;
}

/** Close reason when the caller's role lacks the permission a socket needs. */
export const WS_REASON_PERMISSION_DENIED = 'PERMISSION_DENIED';
/** Close reason when the permission check could not be completed. */
export const WS_REASON_PERMISSION_CHECK_UNAVAILABLE = 'PERMISSION_CHECK_UNAVAILABLE';

/**
 * How a socket closes for the answer of a permission check (the
 * `checkPermission` decorator from @bigbluebam/permissions): null when the
 * check allows. A denied permission closes 4003, which clients treat as
 * final (the Bin and Blip SPAs stop reconnecting on it); an unanswered check closes 1011 (server error) so the client may
 * retry; a missing session closes 4001.
 */
export function wsRefusalForPermissionCheck(
  check: 'allow' | 'deny' | 'unauthenticated' | 'unavailable',
): WsRefusal | null {
  switch (check) {
    case 'allow':
      return null;
    case 'deny':
      return { code: WS_CLOSE.NOT_A_MEMBER, reason: WS_REASON_PERMISSION_DENIED };
    case 'unauthenticated':
      return { code: WS_CLOSE.UNAUTHORIZED, reason: WS_REASON_UNAUTHORIZED };
    default:
      return { code: 1011, reason: WS_REASON_PERMISSION_CHECK_UNAVAILABLE };
  }
}

/** The 429 body when an IP has too many failed device-token checks. */
export function deviceAuthThrottledBody(requestId: string) {
  return {
    error: {
      code: 'RATE_LIMITED',
      message: 'Too many invalid device tokens; try again in a minute',
      details: [],
      request_id: requestId,
    },
  };
}

/** The standard 401 body for a failed device token. */
export function deviceAuthErrorBody(code: DeviceAuthErrorCode, requestId: string) {
  return {
    error: {
      code,
      message: DEVICE_AUTH_ERROR_MESSAGES[code],
      details: [],
      request_id: requestId,
    },
  };
}
