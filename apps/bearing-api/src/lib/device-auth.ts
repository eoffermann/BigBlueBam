/**
 * Device (mobile) Bearer tokens for this service. The Bam api mints them
 * (POST /b3/api/auth/token); every service accepts them. Token format,
 * hashing and the expiry decision come from @bigbluebam/shared so all
 * services agree; this file only runs the lookups against the shared
 * sessions / device_session_revocations tables (migration 0400).
 *
 * Identical copy in every satellite service (scripts keep them in step):
 * apps/<service>-api/src/lib/device-auth.ts
 */
import { sql } from 'drizzle-orm';
import {
  type DeviceAuthErrorCode,
  DeviceAuthFailureLimiter,
  classifyDeviceSession,
  hashDeviceToken,
  nextDeviceSessionExpiry,
} from '@bigbluebam/shared';
import { db } from '../db/index.js';

export interface DeviceUserRow {
  id: string;
  org_id: string;
  email: string;
  display_name: string;
  avatar_url: string | null;
  timezone: string;
  is_active: boolean;
  is_superuser: boolean;
}

export type DeviceAuthResult =
  | {
      ok: true;
      sessionId: string;
      deviceId: string;
      activeOrgId: string | null;
      expiresAt: Date;
      user: DeviceUserRow;
    }
  | { ok: false; code: DeviceAuthErrorCode };

/** Per-instance cap on failed device-token checks per IP (see shared). */
export const deviceAuthFailures = new DeviceAuthFailureLimiter();

interface SessionRow {
  id: string;
  device_id: string;
  expires_at: Date | string;
  last_used_at: Date | string | null;
  active_org_id: string | null;
  user_id: string;
  org_id: string;
  email: string;
  display_name: string;
  avatar_url: string | null;
  timezone: string;
  is_active: boolean;
  is_superuser: boolean;
}

/**
 * Resolve a bbs_ token. On success the sliding expiry is moved (at most once
 * an hour) and last_used_at bumped, fire-and-forget.
 */
export async function authenticateDeviceToken(
  token: string,
  onWriteError: (err: unknown) => void = () => {},
): Promise<DeviceAuthResult> {
  const now = new Date();
  const tokenHash = await hashDeviceToken(token);
  const rows = (await db.execute(sql`
    SELECT s.id, s.device_id, s.expires_at, s.last_used_at, s.active_org_id,
           u.id AS user_id, u.org_id, u.email, u.display_name, u.avatar_url,
           u.timezone, u.is_active, u.is_superuser
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ${tokenHash} AND s.kind = 'device'
    LIMIT 1
  `)) as unknown as SessionRow[];
  const row = rows[0];

  let revocation: { expires_at: Date | string } | null = null;
  if (!row) {
    const revs = (await db.execute(sql`
      SELECT expires_at FROM device_session_revocations
      WHERE token_hash = ${tokenHash}
      LIMIT 1
    `)) as unknown as { expires_at: Date | string }[];
    revocation = revs[0] ?? null;
  }

  const verdict = classifyDeviceSession(
    {
      session: row ? { expires_at: row.expires_at, user_is_active: row.is_active } : null,
      revocation,
    },
    now,
  );
  if (!verdict.ok) return verdict;
  if (!row) return { ok: false, code: 'INVALID_TOKEN' };

  const currentExpiry = new Date(row.expires_at);
  const next = nextDeviceSessionExpiry(currentExpiry, now);
  const lastUsed = row.last_used_at ? new Date(row.last_used_at).getTime() : 0;
  if (next) {
    db.execute(sql`UPDATE sessions SET expires_at = ${next.toISOString()}::timestamptz, last_used_at = ${now.toISOString()}::timestamptz WHERE id = ${row.id}`).catch(
      onWriteError,
    );
  } else if (now.getTime() - lastUsed > 60_000) {
    db.execute(sql`UPDATE sessions SET last_used_at = ${now.toISOString()}::timestamptz WHERE id = ${row.id}`).catch(onWriteError);
  }

  return {
    ok: true,
    sessionId: row.id,
    deviceId: row.device_id,
    activeOrgId: row.active_org_id,
    expiresAt: next ?? currentExpiry,
    user: {
      id: row.user_id,
      org_id: row.org_id,
      email: row.email,
      display_name: row.display_name,
      avatar_url: row.avatar_url,
      timezone: row.timezone,
      is_active: row.is_active,
      is_superuser: row.is_superuser,
    },
  };
}
