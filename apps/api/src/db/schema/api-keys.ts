import { pgTable, uuid, varchar, text, timestamp, index, uniqueIndex, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { users } from './users.js';
import { organizations } from './organizations.js';

// P2-8 (FIXED): API keys are now bound to a single org via the `org_id`
// column (migration 0007_api_keys_org_scope.sql). The auth plugin uses
// `api_keys.org_id` as the authoritative org context for Bearer-token
// requests, so a key issued for org A never leaks to org B even if the
// owning user joins additional orgs via organization_memberships.
// X-Org-Id header is ignored for non-SuperUser API key auth.
export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    org_id: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 255 }).notNull(),
    key_hash: text('key_hash').notNull(),
    key_prefix: varchar('key_prefix', { length: 12 }).notNull(),
    // Migration 0412: SHA-256 (hex) of the full token, unique. Keys are
    // found by this column (apiKeyLookupHash in @bigbluebam/shared); NULL
    // only for keys minted before 0412 until their first successful use.
    key_lookup: varchar('key_lookup', { length: 64 }),
    scope: varchar('scope', { length: 50 }).default('read').notNull(),
    project_ids: uuid('project_ids').array(),
    expires_at: timestamp('expires_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    last_used_at: timestamp('last_used_at', { withTimezone: true }),
    // Wave 1.A - rotation fields (migration 0117).
    rotated_at: timestamp('rotated_at', { withTimezone: true }),
    rotation_grace_expires_at: timestamp('rotation_grace_expires_at', { withTimezone: true }),
    predecessor_id: uuid('predecessor_id').references(
      (): AnyPgColumn => apiKeys.id,
      { onDelete: 'set null' },
    ),
    // Migration 0405: who minted the key when it was not the key's own user
    // (an org admin through POST /org/members/:id/api-keys). Such a key acts
    // as its user in api_keys.org_id only and never carries SuperUser
    // powers (apiKeyHolder in @bigbluebam/shared). NULL for keys a user minted for
    // themselves. Deliberately no foreign key: removing the minter's users
    // row must not turn the key back into an unpinned one.
    minted_by: uuid('minted_by'),
  },
  (table) => [
    index('api_keys_user_id_idx').on(table.user_id),
    index('api_keys_key_prefix_idx').on(table.key_prefix),
    uniqueIndex('api_keys_key_lookup_idx').on(table.key_lookup).where(sql`key_lookup IS NOT NULL`),
    index('idx_api_keys_org_id').on(table.org_id),
    index('idx_api_keys_rotation_grace').on(table.rotation_grace_expires_at),
    index('idx_api_keys_predecessor').on(table.predecessor_id),
  ],
);
