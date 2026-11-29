import {
  boolean,
  pgTable,
  uuid,
  varchar,
  date,
  timestamp,
  index,
  integer,
  text,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { organizations, users, projects } from './bbb-refs.js';

// A contract (or amendment) Bulwark tracks (spec 3.1). project_id is the scoping anchor
// for read AND write project-membership checks (spec 2.5); a null-job contract holds only
// manual-trigger or calendar obligations. supersedes_contract_id is a self-FK created by
// migration 0234 and declared here with an `(): AnyPgColumn =>` callback (#360). bin_asset_id / counterparty_id are dotted refs with NO
// cross-schema FK (the entity_links convention, D8).
export const bulwarkContracts = pgTable(
  'bulwark_contracts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organization_id: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    project_id: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    title: varchar('title', { length: 512 }).notNull(),
    contract_kind: varchar('contract_kind', { length: 32 }).notNull().default('subcontract'),
    supersedes_contract_id: uuid('supersedes_contract_id').references((): AnyPgColumn => bulwarkContracts.id, { onDelete: 'set null' }),
    timezone: varchar('timezone', { length: 64 }).notNull().default('UTC'),
    jurisdiction: varchar('jurisdiction', { length: 32 }),
    bin_asset_id: uuid('bin_asset_id').notNull(),
    counterparty_type: varchar('counterparty_type', { length: 32 }),
    counterparty_id: uuid('counterparty_id'),
    effective_date: date('effective_date'),
    expiry_date: date('expiry_date'),
    status: varchar('status', { length: 16 }).notNull().default('active'),
    extraction_status: varchar('extraction_status', { length: 16 }).notNull().default('pending'),
    extracted_at: timestamp('extracted_at', { withTimezone: true }),
    source_doc_hash: varchar('source_doc_hash', { length: 64 }),
    // The extraction claim (#426, migration 0366): set by the run that owns the extraction,
    // heartbeated per chunk, cleared when it finishes. See lib/extraction-claim.ts.
    extraction_claim_token: uuid('extraction_claim_token'),
    extraction_claimed_at: timestamp('extraction_claimed_at', { withTimezone: true }),
    // The hash of the document the claim holder is extracting (#436, migration 0370), so a call
    // for a different version is told to retry instead of being dropped as in_progress.
    extraction_claim_doc_hash: varchar('extraction_claim_doc_hash', { length: 64 }),
    // A newer document version refused while another version's run held the claim (#451,
    // migration 0372): the finishing run and the re-drive tick re-queue it. Cleared by the run that
    // covers it.
    extraction_pending_doc_hash: varchar('extraction_pending_doc_hash', { length: 64 }),
    extraction_pending_at: timestamp('extraction_pending_at', { withTimezone: true }),
    // Consecutive runs abandoned mid-way (#452, migration 0373): counted when a successor closes
    // the dead run, reset when a run reaches its end or a person re-extracts. At the limit the
    // contract is parked as failed with extraction_error saying why, and is not re-driven.
    extraction_abandon_count: integer('extraction_abandon_count').notNull().default(0),
    extraction_error: text('extraction_error'),
    // Set when a run of this contract died while other runs shared its process (#463, migration
    // 0376), so the death could not be pinned on it: its next runs start only with the process to
    // themselves, and only a death while running alone counts toward extraction_abandon_count.
    // Cleared when a run reaches its end.
    extraction_run_alone: boolean('extraction_run_alone').notNull().default(false),
    created_by: uuid('created_by')
      .notNull()
      .references(() => users.id),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_bulwark_contracts_org_status').on(table.organization_id, table.status),
    index('idx_bulwark_contracts_org_project').on(table.organization_id, table.project_id),
    index('idx_bulwark_contracts_org_bin_asset').on(table.organization_id, table.bin_asset_id),
    index('idx_bulwark_contracts_org_expiry').on(table.organization_id, table.expiry_date),
    index('idx_bulwark_contracts_supersedes').on(table.supersedes_contract_id),
  ],
);
