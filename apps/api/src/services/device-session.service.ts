/**
 * Device (mobile) Bearer sessions for the Bam api. Token format, hashing and
 * expiry rules live in @bigbluebam/shared (device-session.ts) so every
 * service applies the same decision; this module owns the api's queries.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import {
  type DeviceAuthErrorCode,
  type DevicePlatform,
  classifyDeviceSession,
  deviceSessionExpiry,
  hashDeviceToken,
  mintDeviceToken,
  nextDeviceSessionExpiry,
} from '@bigbluebam/shared';
import { db } from '../db/index.js';
import { deviceSessionRevocations, sessions } from '../db/schema/sessions.js';
import { users } from '../db/schema/users.js';

export interface DeviceInfo {
  device_name: string;
  platform: DevicePlatform;
  app_id?: string | null;
}

export interface SessionMeta {
  ipAddress?: string | null;
  userAgent?: string | null;
}

/** Create a device session; returns the raw token (shown once) and the row. */
export async function createDeviceSession(userId: string, device: DeviceInfo, meta?: SessionMeta) {
  const token = mintDeviceToken();
  const tokenHash = await hashDeviceToken(token);
  const [session] = await db
    .insert(sessions)
    .values({
      // As secret as a web session id: services look sessions up by id from
      // the cookie, so the row id must never be guessable or returned.
      id: `dev_${randomBytes(32).toString('base64url')}`,
      user_id: userId,
      expires_at: deviceSessionExpiry(new Date()),
      data: {},
      ip_address: meta?.ipAddress ?? null,
      user_agent: meta?.userAgent ? meta.userAgent.slice(0, 512) : null,
      kind: 'device',
      token_hash: tokenHash,
      device_id: randomUUID(),
      device_name: device.device_name,
      platform: device.platform,
      app_id: device.app_id ?? null,
    })
    .returning();
  if (!session) throw new Error('device session insert returned no row');
  return { token, session };
}

const userColumns = {
  id: users.id,
  org_id: users.org_id,
  email: users.email,
  display_name: users.display_name,
  avatar_url: users.avatar_url,
  timezone: users.timezone,
  is_active: users.is_active,
  is_superuser: users.is_superuser,
  kind: users.kind,
  last_seen_at: users.last_seen_at,
};

export type DeviceAuthResult =
  | {
      ok: true;
      session: typeof sessions.$inferSelect;
      user: {
        id: string;
        org_id: string;
        email: string;
        display_name: string;
        avatar_url: string | null;
        timezone: string;
        is_active: boolean;
        is_superuser: boolean;
        kind: 'human' | 'agent' | 'service';
        last_seen_at: Date | null;
      };
    }
  | { ok: false; code: DeviceAuthErrorCode };

/** Resolve a bbs_ token to its live session, or the reason it is refused. */
export async function authenticateDeviceToken(token: string, now = new Date()): Promise<DeviceAuthResult> {
  const tokenHash = await hashDeviceToken(token);
  const [row] = await db
    .select({ session: sessions, user: userColumns })
    .from(sessions)
    .innerJoin(users, eq(sessions.user_id, users.id))
    .where(and(eq(sessions.token_hash, tokenHash), eq(sessions.kind, 'device')))
    .limit(1);

  let revocation: { expires_at: Date } | null = null;
  if (!row) {
    const [rev] = await db
      .select({ expires_at: deviceSessionRevocations.expires_at })
      .from(deviceSessionRevocations)
      .where(eq(deviceSessionRevocations.token_hash, tokenHash))
      .limit(1);
    revocation = rev ?? null;
  }

  const verdict = classifyDeviceSession(
    {
      session: row ? { expires_at: row.session.expires_at, user_is_active: row.user.is_active } : null,
      revocation,
    },
    now,
  );
  if (!verdict.ok) return verdict;
  if (!row) return { ok: false, code: 'INVALID_TOKEN' };
  return { ok: true, session: row.session, user: row.user as Extract<DeviceAuthResult, { ok: true }>['user'] };
}

/**
 * Slide the expiry (at most once an hour) and bump last_used_at. Returns the
 * expiry the client should see. Writes are fire-and-forget.
 */
export function touchDeviceSession(
  session: { id: string; expires_at: Date; last_used_at: Date | null },
  onError: (err: unknown) => void,
  now = new Date(),
): Date {
  const next = nextDeviceSessionExpiry(new Date(session.expires_at), now);
  const lastUsed = session.last_used_at ? new Date(session.last_used_at).getTime() : 0;
  if (next || now.getTime() - lastUsed > 60_000) {
    db.update(sessions)
      .set(next ? { expires_at: next, last_used_at: now } : { last_used_at: now })
      .where(eq(sessions.id, session.id))
      .catch(onError);
  }
  return next ?? new Date(session.expires_at);
}

export async function listDevices(userId: string) {
  return db
    .select({
      device_id: sessions.device_id,
      device_name: sessions.device_name,
      platform: sessions.platform,
      app_id: sessions.app_id,
      created_at: sessions.created_at,
      last_used_at: sessions.last_used_at,
      expires_at: sessions.expires_at,
    })
    .from(sessions)
    .where(and(eq(sessions.user_id, userId), eq(sessions.kind, 'device')))
    .orderBy(desc(sessions.created_at));
}

/** Delete one of the user's device sessions. Returns false if not found. */
export async function revokeDevice(userId: string, deviceId: string): Promise<boolean> {
  const deleted = await db
    .delete(sessions)
    .where(
      and(eq(sessions.user_id, userId), eq(sessions.device_id, deviceId), eq(sessions.kind, 'device')),
    )
    .returning({ id: sessions.id });
  return deleted.length > 0;
}

export async function setDeviceActiveOrg(sessionId: string, orgId: string | null) {
  await db.update(sessions).set({ active_org_id: orgId }).where(eq(sessions.id, sessionId));
}
