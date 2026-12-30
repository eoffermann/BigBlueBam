// NOTE: @bigbluebam/db-stubs provides minimal versions of these tables.
// This file retains the full column set needed by this service's auth
// plugin and domain queries. Once db-stubs is enriched with the full
// auth-necessary columns, these can be replaced with re-exports.
import {
  pgTable,
  uuid,
  varchar,
  text,
  jsonb,
  timestamp,
  boolean,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

// Minimal stubs for Bam tables referenced by Brief
// These mirror the existing Bam schema but are defined here so
// brief-api can reference them without importing from @bigbluebam/api.

export const organizations = pgTable('organizations', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 255 }).notNull(),
  slug: varchar('slug', { length: 100 }).unique().notNull(),
  logo_url: text('logo_url'),
  plan: varchar('plan', { length: 50 }).default('free').notNull(),
  settings: jsonb('settings').default({}).notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    org_id: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    email: varchar('email', { length: 320 }).unique().notNull(),
    display_name: varchar('display_name', { length: 100 }).notNull(),
    avatar_url: text('avatar_url'),
    password_hash: text('password_hash'),
    timezone: varchar('timezone', { length: 50 }).default('UTC').notNull(),
    notification_prefs: jsonb('notification_prefs').default({}).notNull(),
    is_active: boolean('is_active').default(true).notNull(),
    is_superuser: boolean('is_superuser').default(false).notNull(),
    last_seen_at: timestamp('last_seen_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('users_org_id_idx').on(table.org_id),
    index('users_email_idx').on(table.email),
  ],
);

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    data: jsonb('data').default({}).notNull(),
    // Set by Bam's /auth/switch-org. The column already exists (apps/api
    // owns it); declared here so the auth plugin can read it.
    active_org_id: uuid('active_org_id'),
  },
  (table) => [
    index('sessions_user_id_idx').on(table.user_id),
    index('sessions_expires_at_idx').on(table.expires_at),
  ],
);

export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 255 }).notNull(),
    key_hash: text('key_hash').notNull(),
    key_prefix: varchar('key_prefix', { length: 12 }).notNull(),
    scope: varchar('scope', { length: 50 }).default('read').notNull(),
    project_ids: uuid('project_ids').array(),
    expires_at: timestamp('expires_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    last_used_at: timestamp('last_used_at', { withTimezone: true }),
    // Migration 0405: set when someone other than the key's user minted it;
    // apiKeyHolder (@bigbluebam/shared) drops SuperUser powers for such keys.
    minted_by: uuid('minted_by'),
    // Migration 0412: SHA-256 of the full token (apiKeyLookupHash in
    // @bigbluebam/shared); how a key is found.
    key_lookup: varchar('key_lookup', { length: 64 }),
    // The org the key acts in, and its rotation window (columns owned by
    // apps/api; read here so the shared key rules apply).
    org_id: uuid('org_id').notNull(),
    rotated_at: timestamp('rotated_at', { withTimezone: true }),
    rotation_grace_expires_at: timestamp('rotation_grace_expires_at', { withTimezone: true }),
  },
  (table) => [
    index('api_keys_user_id_idx').on(table.user_id),
    index('api_keys_key_prefix_idx').on(table.key_prefix),
  ],
);

export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    org_id: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 255 }).notNull(),
    slug: varchar('slug', { length: 100 }).notNull(),
    description: text('description'),
    is_archived: boolean('is_archived').default(false).notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('projects_org_id_idx').on(table.org_id),
    uniqueIndex('projects_org_slug_idx').on(table.org_id, table.slug),
  ],
);

export const projectMemberships = pgTable(
  'project_memberships',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    project_id: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: varchar('role', { length: 50 }).default('member').notNull(),
    joined_at: timestamp('joined_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('project_memberships_unique_idx').on(table.project_id, table.user_id),
    index('project_memberships_user_id_idx').on(table.user_id),
  ],
);

export const organizationMemberships = pgTable(
  'organization_memberships',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    org_id: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    is_default: boolean('is_default').default(false).notNull(),
    joined_at: timestamp('joined_at', { withTimezone: true }).defaultNow().notNull(),
    invited_by: uuid('invited_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (table) => [
    uniqueIndex('org_memberships_user_org_idx').on(table.user_id, table.org_id),
    index('org_memberships_user_id_idx').on(table.user_id),
    index('org_memberships_org_id_idx').on(table.org_id),
  ],
);

// Stub for tasks table (from Bam) — referenced by brief_task_links
export const tasks = pgTable('tasks', {
  id: uuid('id').primaryKey().defaultRandom(),
  org_id: uuid('org_id')
    .notNull()
    .references(() => organizations.id),
  project_id: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  title: varchar('title', { length: 500 }).notNull(),
});

// Stub for beacon_entries table — referenced by brief_beacon_links and promoted_to_beacon_id
export const beaconEntries = pgTable('beacon_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  organization_id: uuid('organization_id')
    .notNull()
    .references(() => organizations.id),
  title: varchar('title', { length: 512 }).notNull(),
  // Unique per organization, UNIQUE (organization_id, slug): see
  // apps/beacon-api/src/db/schema/beacon-entries.ts (migration 0409).
  slug: varchar('slug', { length: 256 }).notNull(),
  body_markdown: text('body_markdown').notNull(),
  body_html: text('body_html'),
  status: varchar('status', { length: 50 }).default('Draft').notNull(),
  visibility: varchar('visibility', { length: 50 }).default('Project').notNull(),
  created_by: uuid('created_by')
    .notNull()
    .references(() => users.id),
  owned_by: uuid('owned_by')
    .notNull()
    .references(() => users.id),
});

// Wave E.F: per-action permissions group memberships, used to resolve role
// in the auth plugin. Full schema lives in apps/api.
export const permissionGroups = pgTable('permission_groups', {
  id: uuid('id').primaryKey(),
  name: text('name').notNull(),
  scope_type: text('scope_type').notNull(),
  scope_id: uuid('scope_id'),
  is_builtin: boolean('is_builtin').default(false).notNull(),
  legacy_role: text('legacy_role'),
  deleted_at: timestamp('deleted_at', { withTimezone: true }),
});

export const accountGroupMemberships = pgTable('account_group_memberships', {
  user_id: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  group_id: uuid('group_id')
    .notNull()
    .references(() => permissionGroups.id, { onDelete: 'restrict' }),
  scope_type: text('scope_type').notNull(),
  scope_id: uuid('scope_id'),
  detached_at: timestamp('detached_at', { withTimezone: true }),
  granted_at: timestamp('granted_at', { withTimezone: true }).defaultNow().notNull(),
});

// SuperUser impersonation sessions. Canonical definition lives in
// @bigbluebam/db-stubs (subset of apps/api/src/db/schema/impersonation-sessions.ts).
// Re-exported here so this service's auth plugin can verify an active,
// unexpired impersonation session before honoring X-Impersonate-User.
export { impersonationSessions } from '@bigbluebam/db-stubs';
