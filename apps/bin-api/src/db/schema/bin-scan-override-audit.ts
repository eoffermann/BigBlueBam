import { pgTable, uuid, varchar, text, timestamp, index } from 'drizzle-orm/pg-core';
import { organizations, users } from './bbb-refs.js';

// Append-only record of every scan-override grant and revoke (0383, #495): who acted (and who
// they were impersonating as, if anyone), on which exact version, why, and the version's verdict
// at the time. asset_id / version_id carry no foreign key so the record outlives a deleted asset.
export const binScanOverrideAudit = pgTable(
  'bin_scan_override_audit',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    org_id: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    asset_id: uuid('asset_id').notNull(),
    version_id: uuid('version_id').notNull(),
    // grant | revoke
    action: varchar('action', { length: 10 }).notNull(),
    actor_id: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    impersonator_id: uuid('impersonator_id').references(() => users.id, { onDelete: 'set null' }),
    reason: text('reason'),
    scan_status: varchar('scan_status', { length: 20 }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('idx_bin_scan_override_audit_asset').on(table.org_id, table.asset_id, table.created_at)],
);
