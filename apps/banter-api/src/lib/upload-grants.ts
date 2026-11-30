/**
 * Upload grants: who may attach a Banter upload key to a message (issue #156).
 *
 * The attachment download route authorizes on the attachment ROW (the caller must
 * be able to read the row's channel), and rows are created by whoever posts a
 * message. Before this module, a poster could attach ANY banter/uploads/ key, so a
 * key someone had seen once (before being removed from a private channel, or in
 * another org) could be re-attached in a channel they can still post to and
 * downloaded again, defeating revocation and org isolation.
 *
 * Now:
 *  - POST /v1/files/upload and /v1/files/presigned-upload record a grant (key, org,
 *    uploader) in banter_upload_grants.
 *  - Posting a message CLAIMS each key: it deletes the poster's own unexpired grant
 *    in the poster's org. A key is attachable once, by its uploader.
 *  - A key with no grant is accepted only when its ORIGINAL attachment (the oldest
 *    row for that key) is in the same channel: re-sharing within the audience that
 *    can already read it. That keeps legacy keys (uploaded before grants existed)
 *    working where they belong, and nowhere else.
 *  - The download route applies the same original-channel rule
 *    (originalChannelForKey), so a row re-attached elsewhere before this fix
 *    cannot be served either.
 */
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';

/** How long an uploaded-but-not-yet-posted key stays attachable. */
export const UPLOAD_GRANT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type Row = Record<string, unknown>;

function rowsOf(result: unknown): Row[] {
  if (Array.isArray(result)) return result as Row[];
  return ((result as { rows?: Row[] })?.rows ?? []) as Row[];
}

/** Record that `storageKey` was issued to `uploaderId` in `orgId`. */
export async function recordUploadGrant(storageKey: string, orgId: string, uploaderId: string): Promise<void> {
  // ISO string + explicit cast: postgres-js rejects a raw Date bound through drizzle's sql``.
  const expiresAt = new Date(Date.now() + UPLOAD_GRANT_TTL_MS).toISOString();
  await db.execute(sql`
    INSERT INTO banter_upload_grants (storage_key, org_id, uploader_id, expires_at)
    VALUES (${storageKey}, ${orgId}, ${uploaderId}, ${expiresAt}::timestamptz)
    ON CONFLICT (storage_key) DO NOTHING
  `);
  // Opportunistic cleanup of this uploader's long-expired, never-posted grants,
  // so the table stays bounded without a sweeper job.
  await db.execute(sql`
    DELETE FROM banter_upload_grants
    WHERE uploader_id = ${uploaderId} AND expires_at < now() - interval '1 day'
  `);
}

/** Anything that can run raw SQL: the pool (`db`) or a transaction handle. */
export type SqlExecutor = Pick<typeof db, 'execute'>;

/** The channel of the oldest attachment row for each key (its original posting). */
export async function originalChannels(keys: string[], executor: SqlExecutor = db): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (keys.length === 0) return out;
  const res = await executor.execute(sql`
    SELECT DISTINCT ON (a.storage_key) a.storage_key, m.channel_id
    FROM banter_message_attachments a
    JOIN banter_messages m ON m.id = a.message_id
    WHERE a.storage_key IN (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})
    ORDER BY a.storage_key, a.created_at ASC, a.id ASC
  `);
  for (const r of rowsOf(res)) out.set(String(r.storage_key), String(r.channel_id));
  return out;
}

export async function originalChannelForKey(key: string): Promise<string | null> {
  return (await originalChannels([key])).get(key) ?? null;
}

/**
 * How long one renewal of a grant's promotion lease lasts (#499, #506). The lease is short and kept
 * alive: the post renews it before each key it promotes (token-guarded, see renewGrantLeases) and a
 * heartbeat renews it every MATERIALIZE_LEASE_HEARTBEAT_MS while the promotion runs, so a live post
 * of up to 20 sequential copies never loses it, while a post whose pod died frees the key within
 * this many seconds instead of locking it for the length of the longest possible promotion.
 *
 * The shape (token + until, renew-or-stop, release only by the holder) matches the Bulwark
 * extraction claim and the Bastion run lease, so a shared row lease (#443) can replace it.
 */
export const MATERIALIZE_LEASE_SECONDS = 2 * 60;

/** How often a running promotion renews its leases. A quarter of the lease: three missed beats are tolerated. */
export const MATERIALIZE_LEASE_HEARTBEAT_MS = (MATERIALIZE_LEASE_SECONDS * 1000) / 4;

export interface GrantLease {
  /** Keys this post now holds the promotion lease for: its own live grants. */
  leased: string[];
  /** Keys of the poster's own live grants that another in-flight post is promoting right now. */
  busy: string[];
  /** Seconds until the longest of the `busy` leases lapses (0 when nothing is busy): the Retry-After. */
  retryAfterSeconds: number;
}

/**
 * Take the promotion lease on the poster's own live grants for `keys` (#499), in its own statement
 * (no transaction stays open). Posting promotes a presigned upload's staged bytes to the write-once
 * final key BEFORE the message transaction opens, so the grant row lock no longer serializes two
 * posts of one key across the copy; this lease does. Only the holder may copy, and only the holder
 * (or nobody, once the lease lapses) may then claim the grant in the message transaction
 * (claimAttachmentKeys with `leaseToken`). The holder keeps the lease alive with renewGrantLeases
 * (#506) and claims a leased key only while the grant still carries its token (`leasedKeys`).
 */
export async function leaseGrantsForPromotion(params: {
  keys: string[];
  orgId: string;
  userId: string;
  token: string;
}): Promise<GrantLease> {
  const keys = [...new Set(params.keys)];
  if (keys.length === 0) return { leased: [], busy: [], retryAfterSeconds: 0 };
  const list = sql.join(
    keys.map((k) => sql`${k}`),
    sql`, `,
  );
  const leasedRes = await db.execute(sql`
    UPDATE banter_upload_grants
    SET materialize_lease_token = ${params.token}::uuid,
        materialize_lease_until = now() + ${MATERIALIZE_LEASE_SECONDS}::int * interval '1 second'
    WHERE storage_key IN (${list})
      AND org_id = ${params.orgId}
      AND uploader_id = ${params.userId}
      AND expires_at > now()
      AND (materialize_lease_until IS NULL OR materialize_lease_until <= now())
    RETURNING storage_key
  `);
  const leased = rowsOf(leasedRes).map((r) => String(r.storage_key));
  const leasedSet = new Set(leased);
  const rest = keys.filter((k) => !leasedSet.has(k));
  if (rest.length === 0) return { leased, busy: [], retryAfterSeconds: 0 };
  const busyRes = await db.execute(sql`
    SELECT storage_key,
           GREATEST(1, CEIL(EXTRACT(EPOCH FROM (materialize_lease_until - now())))::int) AS retry_after
    FROM banter_upload_grants
    WHERE storage_key IN (${sql.join(
      rest.map((k) => sql`${k}`),
      sql`, `,
    )})
      AND org_id = ${params.orgId}
      AND uploader_id = ${params.userId}
      AND expires_at > now()
      AND materialize_lease_until > now()
  `);
  const busyRows = rowsOf(busyRes);
  return {
    leased,
    busy: busyRows.map((r) => String(r.storage_key)),
    retryAfterSeconds: busyRows.reduce((max, r) => Math.max(max, Number(r.retry_after) || 1), 0),
  };
}

/**
 * Renew this post's promotion lease on `keys` (#506) and return the keys it still holds. Guarded by
 * the token alone: a lease taken by another post carries that post's token, so a renewal that
 * returns fewer keys means the lease on the missing ones was lost and this post must stop (copy
 * nothing more, delete nothing at the final key, claim nothing). A lapsed lease whose token is
 * still ours was taken by nobody since, so renewing it is safe.
 */
export async function renewGrantLeases(keys: string[], token: string): Promise<string[]> {
  const unique = [...new Set(keys)];
  if (unique.length === 0) return [];
  const res = await db.execute(sql`
    UPDATE banter_upload_grants
    SET materialize_lease_until = now() + ${MATERIALIZE_LEASE_SECONDS}::int * interval '1 second'
    WHERE storage_key IN (${sql.join(
      unique.map((k) => sql`${k}`),
      sql`, `,
    )})
      AND materialize_lease_token = ${token}::uuid
    RETURNING storage_key
  `);
  return rowsOf(res).map((r) => String(r.storage_key));
}

/** Give up this post's promotion leases (after a failed post; a successful one deleted the grants). */
export async function releaseGrantLeases(keys: string[], token: string): Promise<void> {
  if (keys.length === 0) return;
  await db.execute(sql`
    UPDATE banter_upload_grants
    SET materialize_lease_token = NULL, materialize_lease_until = NULL
    WHERE storage_key IN (${sql.join(
      keys.map((k) => sql`${k}`),
      sql`, `,
    )})
      AND materialize_lease_token = ${token}::uuid
  `);
}

/**
 * `claimed` lists the keys whose grant this call consumed: the poster's own fresh uploads, the only
 * keys whose staged presigned bytes may be moved to their final key (#493).
 */
export type ClaimResult =
  | { ok: true; claimed: string[] }
  | { ok: false; rejected: string[] }
  /**
   * #506: this post leased these keys, but another post has leased them since (this post's lease
   * lapsed). Nothing this post copied may be committed; the caller rolls back and answers 409.
   */
  | { ok: false; lost: string[] };

/**
 * Claim `keys` for a message `userId` is posting in `channelId` (org `orgId`).
 *
 * Issue #168: run this on the SAME transaction (`tx`) that inserts the message and
 * its attachment rows. The grant DELETE then commits only together with those
 * rows: any failure, a crash, or a dropped connection before commit rolls the
 * claim back, so there is no compensating release() to forget or lose. On a
 * rejection the caller must abort (roll back) the transaction, which restores any
 * grant this call consumed; `rejected` lists the keys the poster may not attach.
 */
export async function claimAttachmentKeys(
  params: {
    keys: string[];
    orgId: string;
    userId: string;
    channelId: string;
    /** This post's promotion lease (#499). A grant another post holds a live lease on is not claimed. */
    leaseToken?: string | null;
    /**
     * The keys this post leased with `leaseToken` and promoted (#506). Each is claimed only while
     * its grant still carries `leaseToken`, whether or not the lease has lapsed: a different token
     * (or none) means another post leased the key after this one, so its bytes may have been
     * replaced or removed, and the claim reports the key as `lost` instead.
     */
    leasedKeys?: readonly string[];
  },
  tx: SqlExecutor,
): Promise<ClaimResult> {
  const keys = [...new Set(params.keys)];
  if (keys.length === 0) return { ok: true, claimed: [] };

  const unleasedOk = sql`(materialize_lease_until IS NULL OR materialize_lease_until <= now())`;
  const leased = params.leaseToken ? [...new Set(params.leasedKeys ?? [])].filter((k) => keys.includes(k)) : [];
  let leaseOk = unleasedOk;
  if (params.leaseToken) {
    const ours = sql`materialize_lease_token = ${params.leaseToken}::uuid`;
    leaseOk =
      leased.length > 0
        ? sql`(CASE WHEN storage_key IN (${sql.join(
            leased.map((k) => sql`${k}`),
            sql`, `,
          )}) THEN COALESCE(${ours}, false) ELSE (${unleasedOk} OR COALESCE(${ours}, false)) END)`
        : sql`(${unleasedOk} OR COALESCE(${ours}, false))`;
  }
  const claimedRes = await tx.execute(sql`
    DELETE FROM banter_upload_grants
    WHERE storage_key IN (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})
      AND org_id = ${params.orgId}
      AND uploader_id = ${params.userId}
      AND expires_at > now()
      AND ${leaseOk}
    RETURNING storage_key, org_id, uploader_id, created_at, expires_at
  `);
  const claimedKeys = new Set(rowsOf(claimedRes).map((r) => String(r.storage_key)));

  const lost = leased.filter((k) => !claimedKeys.has(k));
  if (lost.length > 0) return { ok: false, lost };

  const unclaimed = keys.filter((k) => !claimedKeys.has(k));
  if (unclaimed.length > 0) {
    const origins = await originalChannels(unclaimed, tx);
    const rejected = unclaimed.filter((k) => origins.get(k) !== params.channelId);
    if (rejected.length > 0) return { ok: false, rejected };
  }
  return { ok: true, claimed: [...claimedKeys] };
}
