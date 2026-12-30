import { randomBytes } from 'node:crypto';
import { and, eq, asc, desc, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  bayReviewLinks,
  bayAssets,
  bayAssetVersions,
  bayAnnotations,
  bayReviewDecisions,
} from '../db/schema/index.js';
import { users } from '../db/schema/bbb-refs.js';
import { env } from '../env.js';
import { assertBinAssetAccessible } from '../lib/bin-asset-ref.js';
import { NotFoundError, GoneError, ForbiddenError } from './errors.js';

export interface CreateLinkInput {
  asset_id: string;
  expires_in_days?: number | null;
  allow_comments?: boolean;
}

function shareUrl(token: string): string {
  return `${env.PUBLIC_URL.replace(/\/+$/, '')}/bay/r/${token}`;
}

/**
 * Mint a share link for a review the caller's org owns. The link hands the
 * review's Bin file to anyone holding it, so the caller must be able to see
 * that Bin file themselves.
 */
export async function createReviewLink(
  orgId: string,
  userId: string,
  input: CreateLinkInput,
  role = 'member',
) {
  const asset = await db
    .select({ id: bayAssets.id, bin_asset_id: bayAssetVersions.bin_asset_id })
    .from(bayAssets)
    .leftJoin(bayAssetVersions, eq(bayAssetVersions.id, bayAssets.current_version_id))
    .where(and(eq(bayAssets.id, input.asset_id), eq(bayAssets.org_id, orgId)))
    .limit(1);
  if (!asset[0]) throw new NotFoundError('Review not found');
  if (asset[0].bin_asset_id) {
    await assertBinAssetAccessible(asset[0].bin_asset_id, { id: userId, org_id: orgId, role });
  }

  const token = randomBytes(24).toString('hex');
  const expiresAt =
    input.expires_in_days && input.expires_in_days > 0
      ? new Date(Date.now() + input.expires_in_days * 24 * 60 * 60 * 1000)
      : null;

  const rows = await db
    .insert(bayReviewLinks)
    .values({
      org_id: orgId,
      asset_id: input.asset_id,
      token,
      allow_comments: input.allow_comments ?? true,
      created_by: userId,
      expires_at: expiresAt,
    })
    .returning();
  const link = rows[0]!;
  return { ...link, url: shareUrl(link.token) };
}

/** Who is listing share links: canManage is true for callers who may mint and revoke them. */
export interface ReviewLinkReader {
  canManage: boolean;
}

/**
 * List share links for one review (org-scoped). The token is the link's
 * only credential, so the token and URL go only to callers who may manage
 * share links; anyone else sees each link's settings and stats with
 * token and url set to null.
 */
export async function listReviewLinks(orgId: string, assetId: string, reader: ReviewLinkReader) {
  const rows = await db
    .select()
    .from(bayReviewLinks)
    .where(and(eq(bayReviewLinks.org_id, orgId), eq(bayReviewLinks.asset_id, assetId)))
    .orderBy(desc(bayReviewLinks.created_at));
  return rows.map((l) =>
    reader.canManage ? { ...l, url: shareUrl(l.token) } : { ...l, token: null, url: null },
  );
}

/** Revoke a share link (org-scoped). Idempotent. */
export async function revokeReviewLink(id: string, orgId: string) {
  const rows = await db
    .update(bayReviewLinks)
    .set({ revoked_at: new Date() })
    .where(and(eq(bayReviewLinks.id, id), eq(bayReviewLinks.org_id, orgId)))
    .returning();
  if (!rows[0]) throw new NotFoundError('Share link not found');
  return rows[0];
}

// ---------------------------------------------------------------------------
// Public (token-bearer) access — NO org scoping; the token is the credential.
// ---------------------------------------------------------------------------

async function getActiveLink(token: string) {
  const rows = await db
    .select()
    .from(bayReviewLinks)
    .where(eq(bayReviewLinks.token, token))
    .limit(1);
  const link = rows[0];
  // 404 (not 410) for missing/revoked so we don't confirm a token ever existed.
  if (!link || link.revoked_at) throw new NotFoundError('Link not found');
  if (link.expires_at && link.expires_at.getTime() < Date.now()) {
    throw new GoneError('This share link has expired');
  }
  return link;
}

/** Assemble the read-only review bundle for a guest. Returns only safe fields
 *  (no org_id, no internal storage keys). */
export async function getPublicReviewByToken(token: string) {
  const link = await getActiveLink(token);

  // Bump view stats; never block the read on it.
  void db
    .update(bayReviewLinks)
    .set({ view_count: sql`${bayReviewLinks.view_count} + 1`, last_viewed_at: new Date() })
    .where(eq(bayReviewLinks.id, link.id))
    .catch(() => undefined);

  const assetRows = await db
    .select({
      id: bayAssets.id,
      name: bayAssets.name,
      media_kind: bayAssets.media_kind,
      current_version_id: bayAssets.current_version_id,
    })
    .from(bayAssets)
    .where(and(eq(bayAssets.id, link.asset_id), eq(bayAssets.org_id, link.org_id)))
    .limit(1);
  const asset = assetRows[0];
  if (!asset) throw new NotFoundError('Review not found');

  let version: { id: string; version_number: number; bin_asset_id: string | null; media_meta: unknown } | null =
    null;
  let annotations: unknown[] = [];
  let decisions: unknown[] = [];

  if (asset.current_version_id) {
    const vRows = await db
      .select({
        id: bayAssetVersions.id,
        version_number: bayAssetVersions.version_number,
        bin_asset_id: bayAssetVersions.bin_asset_id,
        media_meta: bayAssetVersions.media_meta,
      })
      .from(bayAssetVersions)
      .where(eq(bayAssetVersions.id, asset.current_version_id))
      .limit(1);
    version = vRows[0] ?? null;

    if (version) {
      annotations = await db
        .select({
          id: bayAnnotations.id,
          author_name: sql<string | null>`COALESCE(${users.display_name}, ${bayAnnotations.guest_name})`,
          is_guest: sql<boolean>`${bayAnnotations.author_id} IS NULL`,
          anchor: bayAnnotations.anchor,
          body: bayAnnotations.body,
          resolved: bayAnnotations.resolved,
          created_at: bayAnnotations.created_at,
        })
        .from(bayAnnotations)
        .leftJoin(users, eq(users.id, bayAnnotations.author_id))
        .where(eq(bayAnnotations.version_id, version.id))
        .orderBy(asc(bayAnnotations.created_at));

      decisions = await db
        .select({
          decision: bayReviewDecisions.decision,
          comment: bayReviewDecisions.comment,
          reviewer_name: users.display_name,
          created_at: bayReviewDecisions.created_at,
        })
        .from(bayReviewDecisions)
        .leftJoin(users, eq(users.id, bayReviewDecisions.reviewer_id))
        .where(eq(bayReviewDecisions.version_id, version.id))
        .orderBy(asc(bayReviewDecisions.created_at));
    }
  }

  return {
    name: asset.name,
    media_kind: asset.media_kind,
    allow_comments: link.allow_comments,
    version,
    annotations,
    decisions,
  };
}

/**
 * Resolve the Bin file behind a token's review (for the media stream), with
 * the link's org. The review must belong to the link's org, and the media
 * reader only serves a Bin asset of that same org.
 */
export async function resolveTokenBinAsset(
  token: string,
): Promise<{ bin_asset_id: string; org_id: string } | null> {
  const link = await getActiveLink(token);
  const rows = await db
    .select({ bin_asset_id: bayAssetVersions.bin_asset_id })
    .from(bayAssets)
    .leftJoin(bayAssetVersions, eq(bayAssetVersions.id, bayAssets.current_version_id))
    .where(and(eq(bayAssets.id, link.asset_id), eq(bayAssets.org_id, link.org_id)))
    .limit(1);
  const binAssetId = rows[0]?.bin_asset_id ?? null;
  return binAssetId ? { bin_asset_id: binAssetId, org_id: link.org_id } : null;
}

export interface GuestCommentInput {
  body: string;
  guest_name: string;
  anchor?: Record<string, unknown>;
}

/** Add a guest comment if the link allows it. */
export async function addGuestComment(token: string, input: GuestCommentInput) {
  const link = await getActiveLink(token);
  if (!link.allow_comments) throw new ForbiddenError('Comments are disabled for this link');

  const assetRows = await db
    .select({ current_version_id: bayAssets.current_version_id })
    .from(bayAssets)
    .where(and(eq(bayAssets.id, link.asset_id), eq(bayAssets.org_id, link.org_id)))
    .limit(1);
  const versionId = assetRows[0]?.current_version_id;
  if (!versionId) throw new NotFoundError('This review has no version to comment on');

  const rows = await db
    .insert(bayAnnotations)
    .values({
      version_id: versionId,
      author_id: null,
      guest_name: input.guest_name.slice(0, 120),
      anchor: input.anchor ?? {},
      body: input.body,
    })
    .returning();
  const a = rows[0]!;
  return {
    id: a.id,
    version_id: versionId,
    author_name: input.guest_name.slice(0, 120),
    is_guest: true,
    anchor: a.anchor,
    body: a.body,
    resolved: a.resolved,
    created_at: a.created_at,
  };
}
