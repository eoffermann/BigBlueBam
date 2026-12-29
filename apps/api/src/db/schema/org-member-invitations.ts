import { pgTable, uuid, varchar, timestamp, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { organizations } from './organizations.js';
import { users } from './users.js';

/**
 * Pending invitations for EXISTING accounts to join an org (migration 0403).
 *
 * Inviting an email that already has an account never writes an
 * organization_memberships row. It records one of these rows instead; the
 * invitee accepts or declines it while signed in as themselves, and only
 * acceptance creates the membership (with `role` and `project_ids`).
 * One row per (org, user): re-inviting refreshes the row.
 *
 * `invited_email` is the (lowercased) address the invitation was sent to
 * (migration 0416). Only an account whose current, confirmed address is
 * that one may see or answer the invitation, so changing the account's
 * address to a different mailbox does not carry the invitation along.
 */
export const orgMemberInvitations = pgTable(
  'org_member_invitations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    org_id: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    invited_email: varchar('invited_email', { length: 320 }).notNull(),
    role: varchar('role', { length: 20 }).default('member').notNull(),
    project_ids: uuid('project_ids').array().default([]).notNull(),
    invited_by: uuid('invited_by').references(() => users.id, { onDelete: 'set null' }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    accepted_at: timestamp('accepted_at', { withTimezone: true }),
    declined_at: timestamp('declined_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('org_member_invitations_org_user_idx').on(table.org_id, table.user_id),
    index('org_member_invitations_user_id_idx').on(table.user_id),
  ],
);
