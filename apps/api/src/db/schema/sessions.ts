import { sql } from 'drizzle-orm';
import { pgTable, text, uuid, timestamp, jsonb, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { users } from './users.js';
import { organizations } from './organizations.js';

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    data: jsonb('data').default({}).notNull(),
    active_org_id: uuid('active_org_id').references(() => organizations.id, {
      onDelete: 'set null',
    }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    last_used_at: timestamp('last_used_at', { withTimezone: true }),
    ip_address: text('ip_address'),
    user_agent: text('user_agent'),
    // Device (mobile) sessions, migration 0400. Web sessions keep kind 'web'
    // and null device fields; a device row stores only its token's SHA-256.
    kind: text('kind').notNull().default('web'),
    token_hash: text('token_hash'),
    device_id: uuid('device_id'),
    device_name: text('device_name'),
    platform: text('platform'),
    app_id: text('app_id'),
  },
  (table) => [
    index('sessions_user_id_idx').on(table.user_id),
    index('sessions_expires_at_idx').on(table.expires_at),
    index('sessions_active_org_id_idx').on(table.active_org_id),
    uniqueIndex('sessions_token_hash_uidx')
      .on(table.token_hash)
      .where(sql`${table.token_hash} IS NOT NULL`),
    uniqueIndex('sessions_device_id_uidx')
      .on(table.device_id)
      .where(sql`${table.device_id} IS NOT NULL`),
  ],
);

/** Tombstones for deleted device sessions (trigger-maintained, migration 0400). */
export const deviceSessionRevocations = pgTable('device_session_revocations', {
  token_hash: text('token_hash').primaryKey(),
  user_id: uuid('user_id'),
  device_id: uuid('device_id'),
  revoked_at: timestamp('revoked_at', { withTimezone: true }).defaultNow().notNull(),
  expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
});
