// ---------------------------------------------------------------------------
// beacon_upsert_by_slug service (AGENTIC_TODO §14 Wave 4)
//
// Idempotent create-or-update on `slug` inside the caller's organization.
// Slugs are unique per org (UNIQUE (organization_id, slug), migration 0412),
// so the natural key is (organization_id, slug) and a slug used by another
// org is never seen, updated or returned here.
//
// The update path needs read AND edit rights on the existing entry, using
// the read rule of GET /beacons/:id and the edit rule of PUT /beacons/:id
// (both in lib/beacon-access.ts). That is stricter than PUT alone, and the
// status codes differ from PUT's in two cases:
//   - An entry the caller cannot read gets 409 SLUG_UNAVAILABLE here, even
//     when PUT would let the caller edit it (an org admin editing another
//     member's Private entry by id).
//   - An entry the caller can read but not edit gets 403 here; PUT answers
//     404 when the caller fails its project gate.
// When either check fails nothing is written and no row is returned. Update
// bumps `version` to match `beacon_update` and writes a new
// `beacon_versions` snapshot.
//
// Known residual, shared with POST /beacons: inside one org, 409 versus 201
// tells the caller whether an entry they cannot read already uses the slug
// (POST /beacons shows the same fact through its random suffix). Another
// org's slugs are never visible.
//
// Response envelope: `{ data, created, idempotency_key }`. The idempotency
// key is `slug:<slug>` so log lines for retried webhooks collate.
// ---------------------------------------------------------------------------

import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { beaconEntries, beaconVersions } from '../db/schema/index.js';
import { sanitizeHtml } from '../lib/sanitize.js';
import { resolveBeaconAccess, slugInOrg } from '../lib/beacon-access.js';

export class EntryUpsertError extends Error {
  code: string;
  statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'EntryUpsertError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface EntryUpsertInput {
  slug: string;
  title: string;
  summary?: string | null;
  body_markdown: string;
  body_html?: string | null;
  visibility?: 'Public' | 'Organization' | 'Project' | 'Private';
  project_id?: string | null;
  metadata?: Record<string, unknown>;
  /** Human-friendly note attached to the new version row on update. */
  change_note?: string | null;
}

export interface EntryUpsertResult {
  data: typeof beaconEntries.$inferSelect;
  created: boolean;
  idempotency_key: string;
}

/** The caller's org role and SuperUser flag, as on `request.user`. */
export interface EntryUpsertCaller {
  role: string;
  is_superuser?: boolean;
}

type BeaconRow = typeof beaconEntries.$inferSelect;

/** One message for every 409, so the refusals cannot be told apart. */
const SLUG_UNAVAILABLE_MESSAGE = 'This slug is already in use. Choose a different slug.';

/**
 * Resolve the effective default_expiry_days for a new beacon. Inlined here
 * rather than imported from beacon.service.ts to keep the upsert path
 * self-contained. Falls back to 90 days when no org-level override exists.
 */
async function resolveDefaultExpiryDays(orgId: string): Promise<number> {
  const rows = (await db.execute(
    sql`SELECT default_expiry_days FROM beacon_expiry_policies
        WHERE (scope = 'Organization' AND organization_id = ${orgId})
           OR scope = 'System'
        ORDER BY scope = 'Organization' DESC
        LIMIT 1`,
  )) as unknown as { rows?: Array<{ default_expiry_days: number }> };
  const row = Array.isArray(rows)
    ? (rows[0] as { default_expiry_days: number } | undefined)
    : rows.rows?.[0];
  return row?.default_expiry_days ?? 90;
}

/** Find the caller org's entry for a slug. Never returns another org's row. */
async function findOrgEntry(slug: string, orgId: string): Promise<BeaconRow | undefined> {
  const [row] = await db
    .select()
    .from(beaconEntries)
    .where(slugInOrg(slug, orgId))
    .limit(1);
  // Defensive: the query is already org-scoped; refuse anything else.
  if (!row || row.organization_id !== orgId) return undefined;
  return row;
}

/**
 * Upsert a Beacon entry by slug inside the caller's org.
 *
 * Status codes on refusal (no row is returned in either case):
 *   - 409 SLUG_UNAVAILABLE: the org already has an entry with this slug that
 *     the caller cannot see, or (only before migration 0412 has run) the
 *     slug is held under the old global key. Pick another slug.
 *   - 403 FORBIDDEN: the caller can see the entry but may not edit it.
 */
export async function upsertEntryBySlug(
  input: EntryUpsertInput,
  userId: string,
  orgId: string,
  caller: EntryUpsertCaller,
): Promise<EntryUpsertResult> {
  if (!input.slug || input.slug.trim() === '') {
    throw new EntryUpsertError(
      'VALIDATION_ERROR',
      'slug is required and must be non-empty',
      400,
    );
  }
  if (!input.title || input.title.trim() === '') {
    throw new EntryUpsertError(
      'VALIDATION_ERROR',
      'title is required and must be non-empty',
      400,
    );
  }
  if (!input.body_markdown || input.body_markdown.trim() === '') {
    throw new EntryUpsertError(
      'VALIDATION_ERROR',
      'body_markdown is required and must be non-empty',
      400,
    );
  }

  const slug = input.slug.trim();
  const idempotency_key = `slug:${slug}`;

  // Pre-check so we can discriminate create vs. update before we decide
  // whether to emit a new beacon_versions row and bump `version`.
  let existing = await findOrgEntry(slug, orgId);

  if (!existing) {
    const expiryDays = await resolveDefaultExpiryDays(orgId);
    const expiresAt = new Date(Date.now() + expiryDays * 24 * 60 * 60 * 1000);

    // Race-safe insert: if a parallel writer in the same org took the slug
    // between our pre-check and this statement, ON CONFLICT DO NOTHING
    // returns no row and we fall through to the update path below, which
    // applies the normal read / edit checks to that row.
    //
    // The conflict clause names no target on purpose. A targeted
    // ON CONFLICT (organization_id, slug) only parses once migration 0412 has
    // created that key, so this code would fail every create if it went live
    // before migrate finished. Untargeted, it works with either key: the
    // per-org key after 0412, or the old global UNIQUE (slug) before it. The
    // only unique keys on beacon_entries are the primary key and the slug key.
    const inserted = await db
      .insert(beaconEntries)
      .values({
        slug,
        title: input.title,
        summary: input.summary ?? null,
        body_markdown: input.body_markdown,
        body_html: input.body_html ? sanitizeHtml(input.body_html) : null,
        version: 1,
        status: 'Draft',
        visibility: input.visibility ?? 'Project',
        created_by: userId,
        owned_by: userId,
        project_id: input.project_id ?? null,
        organization_id: orgId,
        expires_at: expiresAt,
        metadata: input.metadata ?? {},
      })
      .onConflictDoNothing()
      .returning();

    const entry = inserted[0];
    if (entry) {
      await db.insert(beaconVersions).values({
        beacon_id: entry.id,
        version: 1,
        title: input.title,
        summary: input.summary ?? null,
        body_markdown: input.body_markdown,
        changed_by: userId,
        change_note: 'Initial version (upsert)',
      });
      return { data: entry, created: true, idempotency_key };
    }

    existing = await findOrgEntry(slug, orgId);
    if (!existing) {
      // The insert hit a slug key but the caller's org has no entry with
      // this slug. That happens only on a database where migration 0412 has
      // not run yet, so slugs are still unique across all orgs. Nothing
      // about the other row is returned.
      throw new EntryUpsertError('SLUG_UNAVAILABLE', SLUG_UNAVAILABLE_MESSAGE, 409);
    }
  }

  // Update path: the org already has an entry with this slug. The caller
  // needs read AND edit rights on it (see the header for how this differs
  // from PUT /beacons/:id) before anything is written.
  const access = await resolveBeaconAccess(existing, {
    userId,
    orgId,
    role: caller.role,
    isSuperuser: caller.is_superuser === true,
  });
  if (!access.canRead) {
    throw new EntryUpsertError('SLUG_UNAVAILABLE', SLUG_UNAVAILABLE_MESSAGE, 409);
  }
  if (!access.canEdit) {
    throw new EntryUpsertError(
      'FORBIDDEN',
      'You do not have permission to modify this beacon',
      403,
    );
  }

  // Bump version and write a snapshot to mirror beacon_update.
  const newVersion = existing.version + 1;
  const [entry] = await db
    .update(beaconEntries)
    .set({
      title: input.title,
      summary: input.summary ?? null,
      body_markdown: input.body_markdown,
      body_html: input.body_html ? sanitizeHtml(input.body_html) : existing.body_html,
      version: newVersion,
      visibility: input.visibility ?? existing.visibility,
      metadata: input.metadata ?? existing.metadata,
      updated_at: new Date(),
    })
    .where(and(eq(beaconEntries.id, existing.id), eq(beaconEntries.organization_id, orgId)))
    .returning();

  if (!entry) {
    throw new EntryUpsertError('INTERNAL', 'Update returned no row', 500);
  }

  await db.insert(beaconVersions).values({
    beacon_id: entry.id,
    version: newVersion,
    title: input.title,
    summary: input.summary ?? null,
    body_markdown: input.body_markdown,
    changed_by: userId,
    change_note: input.change_note ?? 'upserted via beacon_upsert_by_slug',
  });

  return { data: entry, created: false, idempotency_key };
}
