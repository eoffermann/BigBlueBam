import {
  pgTable,
  uuid,
  varchar,
  text,
  bigint,
  integer,
  timestamp,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { users } from './bbb-refs.js';
import { binAssets } from './bin-assets.js';

// Bin asset versions (Bin master §9.1). Versions are IMMUTABLE — each upload
// or structured-editor commit mints a new row; you never edit a version in
// place. version_number is monotonic per asset (unique (asset_id, version_number)).
// Like the asset, a version stores (binding_id, object_key, size, integrity,
// content_type) and does NOT store the provider id directly (§5.4); reads
// resolve binding_id -> active provider.
export const binAssetVersions = pgTable(
  'bin_asset_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    asset_id: uuid('asset_id')
      .notNull()
      .references(() => binAssets.id, { onDelete: 'cascade' }),
    version_number: integer('version_number').notNull(),
    // Storage binding the bytes live on (nullable until the per-org binding
    // resolver lands; the bootstrap `local` provider has no binding row yet).
    binding_id: uuid('binding_id'),
    object_key: varchar('object_key', { length: 1024 }).notNull(),
    size: bigint('size', { mode: 'number' }).notNull(),
    integrity: varchar('integrity', { length: 255 }),
    content_type: varchar('content_type', { length: 255 }).notNull(),
    // The AV verdict for THESE bytes (0382, #493): pending | clean | infected | error | skipped.
    // Kept equal to bin_assets.scan_status while this version is current (a trigger copies it),
    // and frozen once the asset moves on. NULL = superseded before verdicts were kept per version.
    // Readers outside bin-api judge a version with isBinVersionReadable (@bigbluebam/shared).
    scan_status: varchar('scan_status', { length: 20 }).default('pending'),
    // The admin "false positive, serve it anyway" override for THESE bytes (0383, #495). An
    // override covers exactly one version: a new upload starts with none, and every reader honours
    // only the override of the version it reads. Grants and revokes are kept in
    // bin_scan_override_audit.
    scan_override_at: timestamp('scan_override_at', { withTimezone: true }),
    scan_overridden_by: uuid('scan_overridden_by'),
    scan_override_reason: text('scan_override_reason'),
    uploaded_by: uuid('uploaded_by')
      .notNull()
      .references(() => users.id),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_bin_asset_versions_asset_number').on(table.asset_id, table.version_number),
    index('idx_bin_asset_versions_asset').on(table.asset_id),
  ],
);
