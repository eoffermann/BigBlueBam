import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import { drizzle } from 'drizzle-orm/postgres-js';
import { eq, and, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { organizations } from './db/schema/organizations.js';
import { users } from './db/schema/users.js';
import { organizationMemberships } from './db/schema/organization-memberships.js';
import { apiKeys } from './db/schema/api-keys.js';
import { agentPolicies } from './db/schema/agent-policies.js';
import { accountGroupMemberships } from './db/schema/permissions.js';
import { sessions } from './db/schema/sessions.js';
import { projects } from './db/schema/projects.js';
import { pgTable, uuid, varchar, text, timestamp } from 'drizzle-orm/pg-core';
import { apiKeyStorageFields } from '@bigbluebam/shared';

// User-facing passwords (admin-issued resets, the CLI reset-password
// command) all flow through the shared password generator service so a
// SuperUser policy change applies uniformly. Long-form security tokens
// (api keys, locked-account marker hashes) still use randomBytes directly
// because they are not user-typed.
import { generatePassword } from './services/password-generator.service.js';
import { currentAddressConfirmedSet } from './lib/email-confirmation.js';
import { isRunCredentialKeyName } from './lib/run-credential-name.js';
import { seedDefaultPriorities } from './services/priorities.service.js';
import {
  addServiceAccountToProjects,
  type AddServiceAccountToProjectsResult,
} from './services/service-account-projects.js';
import { backfillAcceptedGuestChannelMemberships } from './services/guest-channel-access.service.js';
import {
  findMisplacedLlmProviders,
  disableLlmProviders,
} from './services/llm-provider-audit.service.js';

// Wave E.F: fixed UUIDs of the five built-in permission groups (seeded by
// migration 0146). Used by cli.ts to upsert account_group_memberships
// rows when creating users, replacing the dropped users.role and
// organization_memberships.role columns.
const BUILTIN_GROUP_IDS: Record<string, string> = {
  owner: '11111111-1111-4111-8111-111111111111',
  admin: '22222222-2222-4222-8222-222222222222',
  member: '33333333-3333-4333-8333-333333333333',
  viewer: '44444444-4444-4444-8444-444444444444',
  guest: '55555555-5555-4555-8555-555555555555',
};

// Local reference to the helpdesk_agent_api_keys table (owned by the
// helpdesk-api app) — duplicated here rather than imported so cli.js
// has no cross-app build dependency. HB-28 + HB-49.
const helpdeskAgentApiKeys = pgTable('helpdesk_agent_api_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  bbb_user_id: uuid('bbb_user_id').notNull(),
  // The one org the key was issued for (migration 0429). Nullable only for
  // pre-0429 keys the backfill could not bind; create-helpdesk-agent-key
  // always sets it.
  org_id: uuid('org_id'),
  name: varchar('name', { length: 255 }).notNull(),
  key_hash: text('key_hash').notNull(),
  key_prefix: varchar('key_prefix', { length: 8 }).notNull(),
  expires_at: timestamp('expires_at', { withTimezone: true }),
  revoked_at: timestamp('revoked_at', { withTimezone: true }),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  last_used_at: timestamp('last_used_at', { withTimezone: true }),
});

const VALID_ROLES = ['owner', 'admin', 'member', 'viewer', 'guest'] as const;
const VALID_SCOPES = ['read', 'read_write', 'admin'] as const;

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

/** Slugs reserved by SPA route segments (Helpdesk, platform, etc). */
const RESERVED_ORG_SLUGS = new Set([
  'login', 'register', 'verify', 'tickets',
  'admin', 'api', 'auth', 'health', 'mcp',
  'files', 'static', 'assets',
]);

function printUsage() {
  console.log(`
BigBlueBam CLI

Usage:
  cli <command> [options]

Commands:
  create-admin       Create a new organization with an owner user (+ optional SuperUser)
  create-user        Create a user inside an EXISTING organization with any role
  grant-superuser    Promote an existing user to SuperUser by email
  revoke-superuser   Remove SuperUser privileges from a user by email
  create-api-key     Issue an API key for a user (for agentic / programmatic access)
  create-service-account     Create a locked service-account user + bbam_svc_ API key
                             (--all-projects also adds it to every project in the org)
  add-service-account-to-projects  Add a service account to projects in its org
                             (--all-projects, or --project-id <uuid>[,<uuid>...])
  create-helpdesk-agent-key  Issue a per-agent helpdesk API key for one org (--org-slug or --org-id)
  revoke-api-key     Revoke a Bam API key by its key_prefix (hard delete)
  revoke-helpdesk-agent-key  Revoke a helpdesk agent API key by its key_prefix (soft by default)
  list-orgs          List all organizations (id, slug, name) — helper for other commands
  reset-password     Reset a user's password by email (generates one if --password omitted)
  backfill-guest-channels  Add existing guests to the Banter channels on their accepted
                             invitation (one-time catch-up; safe to re-run, never removes)
  audit-llm-providers  List LLM providers outside their creator's or project's org
                     (--disable turns them off and clears their default flag)
  verify-email       Mark a user's current email address as confirmed (installs without email
                     delivery; a password reset does not confirm it)

Common user roles:       owner, admin, member, viewer, guest
Common API key scopes:   read, read_write, admin

Examples:

  # Bootstrap: create a new org + owner user
  cli create-admin --email admin@example.com --password <pw> --name "Admin" --org "Acme Inc"

  # Bootstrap + make them a platform SuperUser
  cli create-admin --email you@co.com --password <pw> --name "You" --org "Acme" --superuser

  # Promote an existing user to SuperUser (no new org)
  cli grant-superuser --email you@co.com

  # Add a regular member to an existing org
  cli create-user --email alice@co.com --password <pw> --name "Alice" \\
      --org-slug acme --role member

  # Add a watch-only viewer (useful for read-only agents or observers)
  cli create-user --email viewer-bot@co.com --password <pw> --name "Watcher" \\
      --org-slug acme --role viewer

  # Issue a read-only API key for an agent (prints the key ONCE — store it)
  # --org-slug pins the key to exactly one org even if the user joins others.
  cli create-api-key --email viewer-bot@co.com --name "dashboard-bot" --scope read \\
      --org-slug acme

  # Issue a scoped read-write key restricted to one project, 90 day expiry
  cli create-api-key --email alice@co.com --name "ci-bot" --scope read_write \\
      --org-slug acme --project-id <uuid> --expires-days 90

  # Create a locked service account (an agent identity that acts inside one
  # org). Prints the bbam_svc_ token ONCE. Bolt automation actions do not use
  # one: they act as the person who last wrote them, with a per-execution
  # credential.
  cli create-service-account --name "triage-agent" --org-slug acme --all-projects

  # Project routes act for a service account only in projects it belongs to.
  # Add it to the projects it works in (idempotent; re-run after creating
  # projects):
  cli add-service-account-to-projects --email svc+triage-agent-acme@system.local --all-projects

  # Mint a per-agent helpdesk API key for a Bam employee (printed ONCE).
  # --org-slug (or --org-id) is required: the key makes a member a helpdesk
  # agent of that one org (not viewer or guest) and works in no other org.
  cli create-helpdesk-agent-key --email agent@co.com --name "agent-mbp" \\
      --org-slug acme --expires-days 365

  # Revoke a Bam API key by its prefix (user's token is destroyed)
  cli revoke-api-key --prefix bbam_abc

  # Soft-revoke a helpdesk agent key (row kept with revoked_at set)
  cli revoke-helpdesk-agent-key --prefix hdag_xyz

  # Hard-delete (emergencies)
  cli revoke-helpdesk-agent-key --prefix hdag_xyz --hard

  # Reset a user's password (generated 16-char strong password printed once)
  cli reset-password --email user@example.com

  # Reset a user's password to one you supply (min 12 chars)
  cli reset-password --email user@example.com --password 'My$tr0ngPw!'

  # Review LLM providers that sit outside their org, then turn them off
  cli audit-llm-providers
  cli audit-llm-providers --disable
  # Confirm a user's email address by hand (no email delivery configured).
  # Only after checking the person really uses that address.
  cli verify-email --email user@example.com
`);
}

function parseArgs(args: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  const booleanFlags = new Set(['superuser', 'hard', 'force', 'all-projects', 'disable']);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (booleanFlags.has(key)) {
        result[key] = 'true';
      } else if (i + 1 < args.length) {
        result[key] = args[i + 1]!;
        i++;
      }
    }
  }
  return result;
}

function getDb() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('Error: DATABASE_URL environment variable is required');
    process.exit(1);
  }
  const client = postgres(databaseUrl, { max: 1 });
  return { db: drizzle(client), client };
}

function requireFlags(flags: Record<string, string>, required: string[]): void {
  const missing = required.filter((k) => !flags[k]);
  if (missing.length > 0) {
    console.error(`Error: required flag(s) missing: ${missing.map((f) => `--${f}`).join(', ')}`);
    process.exit(1);
  }
}

async function createAdmin(flags: Record<string, string>) {
  requireFlags(flags, ['email', 'password', 'name', 'org']);
  const { email, password, name, org: orgName } = flags;
  const isSuperuser = flags.superuser === 'true';

  if (password!.length < 12) {
    console.error('Error: password must be at least 12 characters');
    process.exit(1);
  }

  const { db, client } = getDb();
  try {
    const passwordHash = await argon2.hash(password!);
    const orgSlug = slugify(orgName!);

    if (RESERVED_ORG_SLUGS.has(orgSlug)) {
      console.error(`Error: slug "${orgSlug}" is reserved. Choose a different org name.`);
      process.exit(1);
    }

    const [org] = await db
      .insert(organizations)
      .values({ name: orgName!, slug: orgSlug })
      .returning();

    const [user] = await db
      .insert(users)
      .values({
        org_id: org!.id,
        email: email!,
        display_name: name!,
        password_hash: passwordHash,
        is_superuser: isSuperuser,
      })
      .returning();

    await db.insert(organizationMemberships).values({
      user_id: user!.id,
      org_id: org!.id,
      is_default: true,
    });
    // Wave E.F: role lives in account_group_memberships.
    await db
      .insert(accountGroupMemberships)
      .values({
        user_id: user!.id,
        group_id: BUILTIN_GROUP_IDS.owner!,
        scope_type: 'org',
        scope_id: org!.id,
      })
      .onConflictDoUpdate({
        target: [
          accountGroupMemberships.user_id,
          accountGroupMemberships.scope_type,
          accountGroupMemberships.scope_id,
        ],
        set: { group_id: BUILTIN_GROUP_IDS.owner! },
      });

    await seedDefaultPriorities(db, org!.id);

    console.log('Admin user created successfully:');
    console.log(`  User ID:   ${user!.id}`);
    console.log(`  Email:     ${user!.email}`);
    console.log(`  Org ID:    ${org!.id}`);
    console.log(`  Org Slug:  ${org!.slug}`);
    if (isSuperuser) console.log(`  SuperUser: yes`);
  } finally {
    await client.end();
  }
}

async function createUser(flags: Record<string, string>) {
  requireFlags(flags, ['email', 'password', 'name']);
  const { email, password, name } = flags;
  const role = flags.role ?? 'member';
  const orgSlug = flags['org-slug'];
  const orgId = flags['org-id'];

  if (password!.length < 12) {
    console.error('Error: password must be at least 12 characters');
    process.exit(1);
  }
  if (!VALID_ROLES.includes(role as (typeof VALID_ROLES)[number])) {
    console.error(`Error: --role must be one of ${VALID_ROLES.join(', ')}`);
    process.exit(1);
  }
  if (!orgSlug && !orgId) {
    console.error('Error: provide either --org-slug or --org-id');
    process.exit(1);
  }

  const { db, client } = getDb();
  try {
    const [org] = orgId
      ? await db.select().from(organizations).where(eq(organizations.id, orgId!)).limit(1)
      : await db.select().from(organizations).where(eq(organizations.slug, orgSlug!)).limit(1);

    if (!org) {
      console.error(`Error: organization not found (${orgId ? `id=${orgId}` : `slug=${orgSlug}`})`);
      console.error('Hint: run `cli list-orgs` to see available organizations');
      process.exit(1);
    }

    const passwordHash = await argon2.hash(password!);
    const [user] = await db
      .insert(users)
      .values({
        org_id: org.id,
        email: email!,
        display_name: name!,
        password_hash: passwordHash,
        is_superuser: false,
      })
      .returning();

    await db.insert(organizationMemberships).values({
      user_id: user!.id,
      org_id: org.id,
      is_default: true,
    });
    // Wave E.F: role lives in account_group_memberships.
    const groupId = BUILTIN_GROUP_IDS[role];
    if (!groupId) {
      console.error(`Error: no built-in group for role "${role}"`);
      process.exit(1);
    }
    await db
      .insert(accountGroupMemberships)
      .values({
        user_id: user!.id,
        group_id: groupId,
        scope_type: 'org',
        scope_id: org.id,
      })
      .onConflictDoUpdate({
        target: [
          accountGroupMemberships.user_id,
          accountGroupMemberships.scope_type,
          accountGroupMemberships.scope_id,
        ],
        set: { group_id: groupId },
      });

    console.log('User created successfully:');
    console.log(`  User ID:  ${user!.id}`);
    console.log(`  Email:    ${user!.email}`);
    console.log(`  Role:     ${role}`);
    console.log(`  Org:      ${org.name} (${org.slug})`);
  } finally {
    await client.end();
  }
}

async function setSuperuser(flags: Record<string, string>, value: boolean) {
  requireFlags(flags, ['email']);
  const { db, client } = getDb();
  try {
    const result = await db
      .update(users)
      .set({ is_superuser: value })
      .where(eq(users.email, flags.email!))
      .returning({ id: users.id, email: users.email });

    if (result.length === 0) {
      console.error(`Error: no user found with email ${flags.email}`);
      process.exit(1);
    }
    console.log(`${value ? 'Granted' : 'Revoked'} SuperUser on ${result[0]!.email} (${result[0]!.id})`);
  } finally {
    await client.end();
  }
}

async function createApiKey(flags: Record<string, string>) {
  requireFlags(flags, ['email', 'name', 'scope']);
  const { email, name, scope } = flags;
  const projectId = flags['project-id'];
  const expiresDaysStr = flags['expires-days'];
  const orgSlug = flags['org-slug'];
  const orgIdFlag = flags['org-id'];

  if (!VALID_SCOPES.includes(scope as (typeof VALID_SCOPES)[number])) {
    console.error(`Error: --scope must be one of ${VALID_SCOPES.join(', ')}`);
    process.exit(1);
  }
  if (!orgSlug && !orgIdFlag) {
    console.error('Error: provide either --org-slug or --org-id (P2-8: API keys must be bound to one org)');
    process.exit(1);
  }
  if (name && isRunCredentialKeyName(name)) {
    console.error('Error: that key name is reserved for Bolt automation runs; choose another --name');
    process.exit(1);
  }

  const { db, client } = getDb();
  try {
    const [user] = await db.select().from(users).where(eq(users.email, email!)).limit(1);
    if (!user) {
      console.error(`Error: no user found with email ${email}`);
      process.exit(1);
    }

    // Resolve the target org by slug or id.
    const [org] = orgIdFlag
      ? await db.select().from(organizations).where(eq(organizations.id, orgIdFlag!)).limit(1)
      : await db.select().from(organizations).where(eq(organizations.slug, orgSlug!)).limit(1);
    if (!org) {
      console.error(
        `Error: organization not found (${orgIdFlag ? `id=${orgIdFlag}` : `slug=${orgSlug}`})`,
      );
      console.error('Hint: run `cli list-orgs` to see available organizations');
      process.exit(1);
    }

    // Verify the user is actually a member of that org — don't let operators
    // mint keys for orgs the user has no business accessing.
    const membership = await db
      .select({ id: organizationMemberships.id })
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.user_id, user.id),
          eq(organizationMemberships.org_id, org.id),
        ),
      )
      .limit(1);
    if (membership.length === 0) {
      console.error(
        `Error: user ${user.email} is not a member of org "${org.slug}" — cannot issue a key scoped to that org`,
      );
      process.exit(1);
    }

    // A project restriction must name a project in the key's org.
    if (projectId) {
      const [project] = await db
        .select({ org_id: projects.org_id })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      if (!project || project.org_id !== org.id) {
        console.error(`Error: project ${projectId} is not in org "${org.slug}"`);
        process.exit(1);
      }
    }

    // Token format: bbam_<base64url 32 bytes>. Stored with its 8-char
    // key_prefix (display hint) and key_lookup (SHA-256 of the token),
    // which is how every service finds the key.
    const randomToken = randomBytes(32).toString('base64url');
    const fullToken = `bbam_${randomToken}`;
    const { key_prefix: prefix, key_lookup: keyLookup } = await apiKeyStorageFields(fullToken);
    const keyHash = await argon2.hash(fullToken);

    const expiresAt = expiresDaysStr
      ? new Date(Date.now() + Number(expiresDaysStr) * 24 * 60 * 60 * 1000)
      : null;

    const [key] = await db
      .insert(apiKeys)
      .values({
        user_id: user.id,
        org_id: org.id,
        name: name!,
        key_hash: keyHash,
        key_prefix: prefix,
        key_lookup: keyLookup,
        scope,
        project_ids: projectId ? [projectId] : null,
        expires_at: expiresAt,
      })
      .returning({ id: apiKeys.id, name: apiKeys.name });

    console.log('API key created successfully:');
    console.log(`  Key ID:    ${key!.id}`);
    console.log(`  Name:      ${key!.name}`);
    console.log(`  User:      ${user.email}`);
    console.log(`  Org:       ${org.name} (${org.slug})`);
    console.log(`  Scope:     ${scope}`);
    if (projectId) console.log(`  Project:   ${projectId}`);
    if (expiresAt) console.log(`  Expires:   ${expiresAt.toISOString()}`);
    console.log('');
    console.log('  ── Store this token NOW — it will not be shown again ──');
    console.log(`  Token:     ${fullToken}`);
    console.log('');
    console.log(`  Use in requests as:  Authorization: Bearer ${fullToken}`);
  } finally {
    await client.end();
  }
}

/**
 * Create a locked service-account user and a bbam_svc_ prefixed API key.
 *
 * Service accounts are used for internal service-to-service calls where
 * there is no real human actor. They share the same users/api_keys tables
 * as normal users but with:
 *   - a placeholder email under @system.local
 *   - an argon2id hash of a random string nobody knows (effectively
 *     password-locked; the account cannot log in via /auth/login)
 *   - role 'member' in its home org
 *   - an API key with prefix `bbam_svc_` (9 chars; auth.ts slices the first
 *     8 so `bbam_svc` is the lookup prefix which is safe and distinct from
 *     the generic `bbam_` key prefix)
 *
 * The caller provides --name (required) and either --org-slug or --org-id.
 */
async function createServiceAccount(flags: Record<string, string>) {
  requireFlags(flags, ['name']);
  const { name } = flags;
  const orgSlug = flags['org-slug'];
  const orgIdFlag = flags['org-id'];
  const scope = flags.scope ?? 'read_write';

  if (!orgSlug && !orgIdFlag) {
    console.error('Error: provide either --org-slug or --org-id');
    process.exit(1);
  }
  if (!VALID_SCOPES.includes(scope as (typeof VALID_SCOPES)[number])) {
    console.error(`Error: --scope must be one of ${VALID_SCOPES.join(', ')}`);
    process.exit(1);
  }

  const safeName = slugify(name!);
  if (!safeName) {
    console.error('Error: --name must slugify to a non-empty identifier');
    process.exit(1);
  }

  const { db, client } = getDb();
  try {
    const [org] = orgIdFlag
      ? await db.select().from(organizations).where(eq(organizations.id, orgIdFlag!)).limit(1)
      : await db.select().from(organizations).where(eq(organizations.slug, orgSlug!)).limit(1);
    if (!org) {
      console.error(
        `Error: organization not found (${orgIdFlag ? `id=${orgIdFlag}` : `slug=${orgSlug}`})`,
      );
      process.exit(1);
    }

    // Build a deterministic placeholder email so re-running the command is
    // idempotent at the directory level (we still create a new API key each
    // run, but the user row is reused if present).
    const email = `svc+${safeName}-${org.slug}@system.local`;

    let [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (!user) {
      // Lock the account with an argon2id hash of a random 32-byte token
      // that we immediately discard. No one knows the password, so login
      // via /auth/login is impossible.
      const lockedPassword = randomBytes(32).toString('base64url');
      const passwordHash = await argon2.hash(lockedPassword);

      [user] = await db
        .insert(users)
        .values({
          org_id: org.id,
          email,
          display_name: `svc:${name}`,
          password_hash: passwordHash,
          is_superuser: false,
          kind: 'service',
        })
        .returning();

      await db.insert(organizationMemberships).values({
        user_id: user!.id,
        org_id: org.id,
        is_default: true,
      });
      // Wave E.F: role lives in account_group_memberships.
      await db
        .insert(accountGroupMemberships)
        .values({
          user_id: user!.id,
          group_id: BUILTIN_GROUP_IDS.member!,
          scope_type: 'org',
          scope_id: org.id,
        })
        .onConflictDoNothing();

      // Permissive §15 policy so the first tool call doesn't fail-closed.
      // Migration 0139 backfilled existing service accounts; new ones
      // minted via this CLI need their row inserted here.
      await db.insert(agentPolicies).values({
        agent_user_id: user!.id,
        org_id: org.id,
        enabled: true,
        allowed_tools: ['*'],
        channel_subscriptions: [],
        updated_by: user!.id,
      });
    }

    // Mint the API key with the bbam_svc_ prefix. key_prefix is the
    // literal 'bbam_svc' for every service key (a display hint only);
    // key_lookup (SHA-256 of the token) is what finds this key.
    const randomToken = randomBytes(32).toString('base64url');
    const fullToken = `bbam_svc_${randomToken}`;
    const { key_prefix: prefix, key_lookup: keyLookup } = await apiKeyStorageFields(fullToken);
    const keyHash = await argon2.hash(fullToken);

    const [key] = await db
      .insert(apiKeys)
      .values({
        user_id: user!.id,
        org_id: org.id,
        name: `${name} (service account)`,
        key_hash: keyHash,
        key_prefix: prefix,
        key_lookup: keyLookup,
        scope,
        project_ids: null,
        expires_at: null,
      })
      .returning({ id: apiKeys.id, name: apiKeys.name });

    console.log('Service account created successfully:');
    console.log(`  User ID:    ${user!.id}`);
    console.log(`  Email:      ${email}`);
    console.log(`  Org:        ${org.name} (${org.slug})`);
    console.log(`  Key ID:     ${key!.id}`);
    console.log(`  Scope:      ${scope}`);
    console.log('');
    console.log('  [Store this token NOW, it will not be shown again]');
    console.log(`  Token:      ${fullToken}`);

    if (flags['all-projects'] === 'true') {
      const result = await addServiceAccountToProjects(db, { userId: user!.id });
      printProjectEnrollment(result);
    } else {
      console.log('');
      console.log('  Project routes act for this account only in projects it belongs to.');
      console.log('  Add it to every project in the org (re-run after creating projects):');
      console.log(`    cli add-service-account-to-projects --email ${email} --all-projects`);
    }
  } finally {
    await client.end();
  }
}

function printProjectEnrollment(result: AddServiceAccountToProjectsResult) {
  console.log('');
  console.log(`  Projects joined now:     ${result.added.length}`);
  console.log(`  Already a member of:     ${result.alreadyMember.length}`);
  if (result.outsideOrg.length > 0) {
    console.log(`  Skipped (not in the account's org or not found): ${result.outsideOrg.join(', ')}`);
  }
}

/**
 * Add a service account to projects in its org, as a project member, so
 * project routes act for it there. Idempotent: re-run after creating
 * projects.
 */
async function addServiceAccountToProjectsCli(flags: Record<string, string>) {
  requireFlags(flags, ['email']);
  const all = flags['all-projects'] === 'true';
  const projectIds = (flags['project-id'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (all === (projectIds.length > 0)) {
    console.error('Error: provide exactly one of --all-projects or --project-id <uuid>[,<uuid>...]');
    process.exit(1);
  }

  const { db, client } = getDb();
  try {
    const [user] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, flags.email!.toLowerCase().trim()))
      .limit(1);
    if (!user) {
      console.error(`Error: no user with email ${flags.email}`);
      process.exit(1);
    }
    const result = await addServiceAccountToProjects(db, {
      userId: user.id,
      projectIds: all ? undefined : projectIds,
    });
    console.log(`Service account ${flags.email} project memberships updated.`);
    printProjectEnrollment(result);
  } finally {
    await client.end();
  }
}

const HELPDESK_KEY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function createHelpdeskAgentKey(flags: Record<string, string>) {
  requireFlags(flags, ['email', 'name']);
  const { email, name } = flags;
  const expiresDaysStr = flags['expires-days'];
  const orgSlug = flags['org-slug'];
  const orgIdFlag = flags['org-id'];

  // A helpdesk agent key is issued for exactly one org
  // (helpdesk_agent_api_keys.org_id, migration 0429): it makes its holder a
  // helpdesk agent of that org only, and requests made with it act there.
  if (!orgSlug && !orgIdFlag) {
    console.error('Error: provide either --org-slug or --org-id (a helpdesk agent key is issued for one org)');
    process.exit(1);
  }
  if (orgSlug && orgIdFlag) {
    console.error('Error: provide only one of --org-slug or --org-id, not both');
    process.exit(1);
  }
  if (orgIdFlag && !HELPDESK_KEY_UUID_RE.test(orgIdFlag)) {
    console.error(`Error: --org-id must be an organization id (a UUID), got "${orgIdFlag}"`);
    console.error('Hint: run `cli list-orgs` to see ids, or pass --org-slug instead');
    process.exit(1);
  }

  const { db, client } = getDb();
  try {
    const [user] = await db.select().from(users).where(eq(users.email, email!)).limit(1);
    if (!user) {
      console.error(`Error: no Bam user found with email ${email}`);
      console.error('Hint: helpdesk agent keys are tied to Bam employee accounts. Create the user with `cli create-user` first.');
      process.exit(1);
    }

    const [org] = orgIdFlag
      ? await db.select().from(organizations).where(eq(organizations.id, orgIdFlag)).limit(1)
      : await db.select().from(organizations).where(eq(organizations.slug, orgSlug ?? '')).limit(1);
    if (!org || org.deleted_at) {
      console.error(
        `Error: organization not found (${orgIdFlag ? `id=${orgIdFlag}` : `slug=${orgSlug}`})`,
      );
      console.error('Hint: run `cli list-orgs` to see available organizations');
      process.exit(1);
    }

    const [membership] = await db
      .select({ id: organizationMemberships.id })
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.user_id, user.id),
          eq(organizationMemberships.org_id, org.id),
        ),
      )
      .limit(1);
    if (!membership) {
      console.error(
        `Error: user ${user.email} is not a member of org "${org.slug}", so no helpdesk agent key can be issued for it`,
      );
      process.exit(1);
    }

    // Token format: hdag_<base64url 32 bytes>. The prefix `hdag_` is
    // distinct from the main bbam_ API keys and from any Bearer JWTs
    // used on customer-facing helpdesk routes, making it obvious at a
    // glance which kind of credential a leaked token is. The auth
    // middleware slices the first 8 characters as the lookup prefix
    // (see apps/helpdesk-api/src/routes/agent.routes.ts), matching the
    // 8-char key_prefix column.
    const randomToken = randomBytes(32).toString('base64url');
    const fullToken = `hdag_${randomToken}`;
    const prefix = fullToken.slice(0, 8);
    const keyHash = await argon2.hash(fullToken);

    const expiresAt = expiresDaysStr
      ? new Date(Date.now() + Number(expiresDaysStr) * 24 * 60 * 60 * 1000)
      : null;

    const [key] = await db
      .insert(helpdeskAgentApiKeys)
      .values({
        bbb_user_id: user.id,
        org_id: org.id,
        name: name!,
        key_hash: keyHash,
        key_prefix: prefix,
        expires_at: expiresAt,
      })
      .returning({ id: helpdeskAgentApiKeys.id, name: helpdeskAgentApiKeys.name });

    console.log('Helpdesk agent API key created successfully:');
    console.log(`  Key ID:    ${key!.id}`);
    console.log(`  Name:      ${key!.name}`);
    console.log(`  Agent:     ${user.email}`);
    console.log(`  Org:       ${org.slug} (${org.id})`);
    if (expiresAt) console.log(`  Expires:   ${expiresAt.toISOString()}`);
    console.log('');
    console.log('  ── Store this token NOW — it will not be shown again ──');
    console.log(`  Token:     ${fullToken}`);
    console.log('');
    console.log(`  Use in requests as:  X-Agent-Key: ${fullToken}`);
    console.log('');
    console.log(
      `  Scope: ${user.email} is a helpdesk agent of "${org.slug}" only, while they are an owner, admin or member there`,
    );
    console.log('  (viewers and guests are never agents). The key works in no other org; issue one per org.');
  } finally {
    await client.end();
  }
}

async function revokeApiKey(flags: Record<string, string>) {
  requireFlags(flags, ['prefix']);
  const { prefix } = flags;
  const idFlag = flags.id;

  const { db, client } = getDb();
  try {
    const rows = await db
      .select({
        id: apiKeys.id,
        name: apiKeys.name,
        user_id: apiKeys.user_id,
        user_email: users.email,
      })
      .from(apiKeys)
      .leftJoin(users, eq(apiKeys.user_id, users.id))
      .where(eq(apiKeys.key_prefix, prefix!));

    if (rows.length === 0) {
      console.error(`Error: no API key found with prefix "${prefix}"`);
      process.exit(1);
    }

    if (rows.length > 1 && !idFlag) {
      console.error(`Error: prefix "${prefix}" matches ${rows.length} keys. Re-run with --id <uuid> to pick one:`);
      for (const r of rows) {
        console.error(`  ${r.id}  name="${r.name}"  user=${r.user_email ?? '(deleted user)'}`);
      }
      process.exit(1);
    }

    const target = idFlag ? rows.find((r) => r.id === idFlag) : rows[0];
    if (!target) {
      console.error(`Error: --id ${idFlag} does not match any of the keys with prefix "${prefix}"`);
      process.exit(1);
    }

    await db.delete(apiKeys).where(eq(apiKeys.id, target.id));

    console.log('API key revoked (deleted):');
    console.log(`  Key ID:    ${target.id}`);
    console.log(`  Name:      ${target.name}`);
    console.log(`  User:      ${target.user_email ?? '(deleted user)'}`);
  } finally {
    await client.end();
  }
}

async function revokeHelpdeskAgentKey(flags: Record<string, string>) {
  requireFlags(flags, ['prefix']);
  const { prefix } = flags;
  const idFlag = flags.id;
  const hard = flags.hard === 'true' || flags.force === 'true';

  const { db, client } = getDb();
  try {
    const rows = await db
      .select({
        id: helpdeskAgentApiKeys.id,
        name: helpdeskAgentApiKeys.name,
        bbb_user_id: helpdeskAgentApiKeys.bbb_user_id,
        org_id: helpdeskAgentApiKeys.org_id,
        revoked_at: helpdeskAgentApiKeys.revoked_at,
        display_name: users.display_name,
        user_email: users.email,
      })
      .from(helpdeskAgentApiKeys)
      .leftJoin(users, eq(helpdeskAgentApiKeys.bbb_user_id, users.id))
      .where(eq(helpdeskAgentApiKeys.key_prefix, prefix!));

    if (rows.length === 0) {
      console.error(`Error: no helpdesk agent key found with prefix "${prefix}"`);
      process.exit(1);
    }

    if (rows.length > 1 && !idFlag) {
      console.error(`Error: prefix "${prefix}" matches ${rows.length} keys. Re-run with --id <uuid> to pick one:`);
      for (const r of rows) {
        console.error(`  ${r.id}  name="${r.name}"  agent=${r.display_name ?? '(deleted)'} <${r.user_email ?? '?'}>`);
      }
      process.exit(1);
    }

    const target = idFlag ? rows.find((r) => r.id === idFlag) : rows[0];
    if (!target) {
      console.error(`Error: --id ${idFlag} does not match any of the keys with prefix "${prefix}"`);
      process.exit(1);
    }

    if (hard) {
      await db.delete(helpdeskAgentApiKeys).where(eq(helpdeskAgentApiKeys.id, target.id));
      console.log('Helpdesk agent API key HARD-deleted:');
    } else {
      if (target.revoked_at) {
        console.log(`Note: key already soft-revoked at ${target.revoked_at.toISOString()} — updating timestamp.`);
      }
      await db
        .update(helpdeskAgentApiKeys)
        .set({ revoked_at: sql`now()` })
        .where(eq(helpdeskAgentApiKeys.id, target.id));
      console.log('Helpdesk agent API key soft-revoked (revoked_at set):');
    }
    console.log(`  Key ID:       ${target.id}`);
    console.log(`  Name:         ${target.name}`);
    console.log(`  Bam user ID:  ${target.bbb_user_id}`);
    console.log(`  Org ID:       ${target.org_id ?? '(none: pre-0429 key, worked in no org)'}`);
    console.log(`  Agent:        ${target.display_name ?? '(deleted user)'} <${target.user_email ?? '?'}>`);
  } finally {
    await client.end();
  }
}

async function listOrgs() {
  const { db, client } = getDb();
  try {
    const rows = await db
      .select({ id: organizations.id, slug: organizations.slug, name: organizations.name })
      .from(organizations)
      .orderBy(organizations.name);

    if (rows.length === 0) {
      console.log('(no organizations)');
      return;
    }
    console.log(`Organizations (${rows.length}):`);
    for (const r of rows) {
      console.log(`  ${r.slug.padEnd(30)} ${r.id}  ${r.name}`);
    }
  } finally {
    await client.end();
  }
}

/**
 * Reset a user's password by email. Generates a strong password (or uses
 * --password if provided), writes the Argon2id hash in a transaction, and
 * deletes every session for the user so any stolen cookie becomes useless
 * after the reset. Prints the new password ONCE — the operator is expected
 * to hand it off to the user out-of-band.
 *
 * Unlike the org-scoped /org/members/:userId/reset-password endpoint this
 * makes NO rank check: an operator running the CLI is assumed to be
 * acting under server credentials and to have already verified the request.
 */
async function resetPasswordCli(flags: Record<string, string>) {
  requireFlags(flags, ['email']);
  const { email } = flags;
  const providedPassword = flags.password;

  if (providedPassword !== undefined && providedPassword.length < 12) {
    console.error('Error: --password must be at least 12 characters');
    process.exit(1);
  }

  const { db, client } = getDb();
  try {
    const [user] = await db
      .select({ id: users.id, email: users.email, display_name: users.display_name })
      .from(users)
      .where(eq(users.email, email!))
      .limit(1);

    if (!user) {
      console.error(`Error: no user found with email ${email}`);
      process.exit(1);
    }

    const rawPassword = providedPassword ?? (await generatePassword());
    const passwordHash = await argon2.hash(rawPassword);
    let sessionsRevoked = 0;

    await db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ password_hash: passwordHash, updated_at: new Date() })
        .where(eq(users.id, user.id));
      // Same semantics as the admin reset-password endpoint: any active
      // cookie for this user must die at the same moment the password does.
      const revoked = await tx
        .delete(sessions)
        .where(eq(sessions.user_id, user.id))
        .returning({ id: sessions.id });
      sessionsRevoked = revoked.length;
    });

    console.log('Password reset successfully:');
    console.log(`  User ID:           ${user.id}`);
    console.log(`  Email:             ${user.email}`);
    if (user.display_name) {
      console.log(`  Name:              ${user.display_name}`);
    }
    console.log(`  New password:      ${rawPassword}`);
    console.log(`  Generated:         ${providedPassword === undefined ? 'yes' : 'no'}`);
    console.log(`  Sessions revoked:  ${sessionsRevoked}`);
    console.log('');
    console.log('Share this password with the user out-of-band. It will not be shown again.');
  } finally {
    await client.end();
  }
}

/**
 * One-time catch-up: guests who accepted an invitation before acceptance
 * started adding their Banter channel memberships get those channels now.
 * Additive and idempotent (see guest-channel-access.service.ts).
 */
async function backfillGuestChannelsCli() {
  const started = Date.now();
  const { db, client } = getDb();
  try {
    console.log('Backfilling Banter channel memberships for accepted guest invitations...');
    const { guests } = await backfillAcceptedGuestChannelMemberships(db, (line) =>
      console.log(line),
    );
    console.log(
      `Done: ${guests} guest(s) checked in ${((Date.now() - started) / 1000).toFixed(1)}s.`,
    );
  } finally {
    await client.end();
  }
}

/**
 * List org- and project-scope LLM providers that sit outside their
 * creator's org, or whose project belongs to another org. With --disable,
 * turn those providers off and clear their default flag (rows are kept).
 */
async function auditLlmProvidersCli(flags: Record<string, string>) {
  const disable = flags.disable === 'true';
  const { db, client } = getDb();
  try {
    console.log('Checking LLM provider rows against their orgs...');
    const misplaced = await findMisplacedLlmProviders(db);
    if (misplaced.length === 0) {
      console.log('No LLM provider rows outside their org were found.');
      return;
    }
    console.log(`Found ${misplaced.length} LLM provider row(s) outside their org:`);
    for (const p of misplaced) {
      console.log(
        `  ${p.id}  scope=${p.scope}  org=${p.organization_id ?? '-'}` +
          `${p.project_id ? `  project=${p.project_id} (project org ${p.project_org_id ?? '-'})` : ''}` +
          `  default=${p.is_default}  enabled=${p.enabled}` +
          `  created_by=${p.creator_email ?? p.created_by}  reasons=${p.reasons.join(',')}`,
      );
    }
    if (!disable) {
      console.log('');
      console.log('Nothing changed. Re-run with --disable to turn these providers off.');
      return;
    }
    const disabled = await disableLlmProviders(
      db,
      misplaced.map((p) => p.id),
    );
    console.log(`Disabled ${disabled.length} provider(s) and cleared their default flag.`);
  } finally {
    await client.end();
  }
}

/**
 * Mark a user's current email address as confirmed, for installs that cannot
 * deliver the confirmation email (no SMTP). Only do this once you know the
 * person really uses that address: a confirmed address lets the account see
 * and accept org invitations sent to it. Same update as redeeming the
 * confirmation link (lib/email-confirmation.ts).
 */
async function verifyEmailCli(flags: Record<string, string>) {
  requireFlags(flags, ['email']);
  const email = flags.email!.toLowerCase().trim();

  const { db, client } = getDb();
  try {
    const [user] = await db
      .update(users)
      .set(currentAddressConfirmedSet())
      .where(sql`lower(${users.email}) = ${email}`)
      .returning({ id: users.id, email: users.email, pending_email: users.pending_email });

    if (!user) {
      console.error(`Error: no user found with email ${email}`);
      process.exit(1);
    }

    console.log('Email address confirmed:');
    console.log(`  User ID:  ${user.id}`);
    console.log(`  Email:    ${user.email}`);
    if (user.pending_email) {
      console.log(`  Note:     a change to ${user.pending_email} is still pending; it is unchanged.`);
    }
  } finally {
    await client.end();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === '--help' || command === '-h') {
    printUsage();
    process.exit(0);
  }

  const flags = parseArgs(args.slice(1));

  try {
    switch (command) {
      case 'create-admin':
        await createAdmin(flags);
        break;
      case 'create-user':
        await createUser(flags);
        break;
      case 'grant-superuser':
        await setSuperuser(flags, true);
        break;
      case 'revoke-superuser':
        await setSuperuser(flags, false);
        break;
      case 'create-api-key':
        await createApiKey(flags);
        break;
      case 'create-service-account':
        await createServiceAccount(flags);
        break;
      case 'add-service-account-to-projects':
        await addServiceAccountToProjectsCli(flags);
        break;
      case 'create-helpdesk-agent-key':
        await createHelpdeskAgentKey(flags);
        break;
      case 'revoke-api-key':
        await revokeApiKey(flags);
        break;
      case 'revoke-helpdesk-agent-key':
        await revokeHelpdeskAgentKey(flags);
        break;
      case 'list-orgs':
        await listOrgs();
        break;
      case 'reset-password':
        await resetPasswordCli(flags);
        break;
      case 'backfill-guest-channels':
        await backfillGuestChannelsCli();
        break;
      case 'audit-llm-providers':
        await auditLlmProvidersCli(flags);
        break;
      case 'verify-email':
        await verifyEmailCli(flags);
        break;
      default:
        console.error(`Unknown command: ${command}`);
        printUsage();
        process.exit(1);
    }
  } catch (err) {
    console.error('Failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('CLI error:', err);
  process.exit(1);
});
