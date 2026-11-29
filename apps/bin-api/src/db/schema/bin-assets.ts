import {
  pgTable,
  uuid,
  varchar,
  bigint,
  timestamp,
  index,
  text,
  doublePrecision,
  integer,
  jsonb,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { organizations, users, projects } from './bbb-refs.js';
import { binFolders } from './bin-folders.js';
import { binAssetVersions } from './bin-asset-versions.js';

// Bin DAM assets (Bin master §9.1). An asset is the catalog entry for a stored
// object; it carries a denormalized current_version_id plus the active-version
// reference shape (binding_id, object_key, size, integrity, content_type — §5.4)
// and does NOT store the provider id directly (reads resolve binding_id ->
// active provider). scan_status gates serving (§9.3): a `pending` asset is
// listable but not served by a presigned GET until the AV scan marks it clean.
//
// Note: current_version_id references bin_asset_versions, which references
// bin_assets back. The FK is nullable (insert the asset, then the version, then
// set current_version_id) and declared with a lazy `(): AnyPgColumn =>` callback
// so the circular import is safe (db:check compares it, issue #360).
export const binAssets = pgTable(
  'bin_assets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    org_id: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    project_id: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    folder_id: uuid('folder_id').references(() => binFolders.id, { onDelete: 'set null' }),
    name: varchar('name', { length: 512 }).notNull(),
    content_type: varchar('content_type', { length: 255 }).notNull(),
    // Denormalized pointer to the active version (FK declared in migration).
    current_version_id: uuid('current_version_id').references((): AnyPgColumn => binAssetVersions.id, { onDelete: 'set null' }),
    // Active-version reference shape (§5.4). binding_id is nullable until the
    // per-org binding resolver lands; the bootstrap `local` provider has no
    // binding row yet.
    binding_id: uuid('binding_id'),
    object_key: varchar('object_key', { length: 1024 }).notNull(),
    size: bigint('size', { mode: 'number' }).notNull().default(0),
    integrity: varchar('integrity', { length: 255 }),
    // pending | clean | infected | error | skipped  (CHECK in migration).
    scan_status: varchar('scan_status', { length: 20 }).notNull().default('pending'),
    // Storage-read deferrals of the pending scan and when the worker may try again (0379, #482).
    // Reset with every return to 'pending'; at the cap the worker marks the asset 'error'.
    scan_attempts: integer('scan_attempts').notNull().default(0),
    scan_next_attempt_at: timestamp('scan_next_attempt_at', { withTimezone: true }),
    // Times the worker put this asset back to pending after the storage cap (0381, #490); at
    // STORAGE_RECOVERY_CAP it keeps its 'error'. Reset with the other scan columns on new bytes.
    scan_recoveries: integer('scan_recoveries').notNull().default(0),
    // Media transcode bookkeeping (0216). The worker generates a web-friendly
    // proxy + poster for clean media versions; serving prefers them. Reset to
    // 'pending' (and keys nulled) on every new version.
    // pending | done | skipped | error
    transcode_status: varchar('transcode_status', { length: 20 }).notNull().default('pending'),
    proxy_object_key: varchar('proxy_object_key', { length: 1024 }),
    poster_object_key: varchar('poster_object_key', { length: 1024 }),
    proxy_content_type: varchar('proxy_content_type', { length: 255 }),
    duration_sec: doublePrecision('duration_sec'),
    // Probe metadata describing the bytes (0223). For models: bounds, counts,
    // skeleton, animations, source up-axis/unit (Bay FBX §3). Copied forward to
    // bay_asset_versions.media_meta at version create so the viewer reads it
    // without a byte round-trip. Generic jsonb; null/{} for un-probed assets.
    media_meta: jsonb('media_meta'),
    // DEPRECATED (expand/contract step 1/2, #495): a read-only mirror of the CURRENT version's
    // override (bin_asset_versions.scan_override_*). Migration 0383's trigger resets it whenever
    // current_version_id moves, so a new upload never inherits it. No serve gate may honour it
    // (they read the version's own override); the asset list still returns it so the SPA can show
    // the badge. Dropped in a later release, once the list projects the version's override.
    scan_override_at: timestamp('scan_override_at', { withTimezone: true }),
    scan_overridden_by: uuid('scan_overridden_by'),
    scan_override_reason: text('scan_override_reason'),
    // organization | project | private (denormalized for the visibility gate).
    visibility: varchar('visibility', { length: 20 }).notNull().default('organization'),
    // Arbitrary user-applied tags for cross-cutting organization + filtering.
    tags: text('tags').array().notNull().default([]),
    created_by: uuid('created_by')
      .notNull()
      .references(() => users.id),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    archived_at: timestamp('archived_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_bin_assets_org').on(table.org_id),
    index('idx_bin_assets_folder').on(table.folder_id),
    index('idx_bin_assets_project').on(table.project_id),
  ],
);
