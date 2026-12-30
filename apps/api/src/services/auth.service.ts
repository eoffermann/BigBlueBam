import { eq, and, sql, isNull } from 'drizzle-orm';
import argon2 from 'argon2';
import { nanoid } from 'nanoid';
import { randomBytes } from 'node:crypto';
import { currentAddressConfirmedSet } from '../lib/email-confirmation.js';
import { db } from '../db/index.js';
import { organizations } from '../db/schema/organizations.js';
import { users } from '../db/schema/users.js';
import { sessions } from '../db/schema/sessions.js';
import { organizationMemberships } from '../db/schema/organization-memberships.js';
import { setUserOrgRole } from './role-resolver.js';
import { seedDefaultPriorities } from './priorities.service.js';
import { type DeviceInfo, createDeviceSession } from './device-session.service.js';
import { env } from '../env.js';
import type { BootstrapInput, RegisterInput, UpdateProfileInput } from '@bigbluebam/shared';

export type LoginFailureReason =
  | 'user_not_found'
  | 'invalid_password'
  | 'account_disabled'
  | 'account_locked'
  | 'unverified_email'
  | 'no_active_org';

export interface SessionMetadata {
  ipAddress?: string | null;
  userAgent?: string | null;
}

function truncateUserAgent(ua: string | null | undefined): string | null {
  if (!ua) return null;
  return ua.length > 512 ? ua.slice(0, 512) : ua;
}

// Precomputed dummy Argon2id hash used to equalize wall-clock time in login()
// when the supplied email does not correspond to a real user, preventing
// timing-based email enumeration. Lazily initialized once per process.
let dummyHashPromise: Promise<string> | null = null;
function getDummyPasswordHash(): Promise<string> {
  if (!dummyHashPromise) {
    dummyHashPromise = argon2.hash(nanoid(32));
  }
  return dummyHashPromise;
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

/**
 * Slugs that collide with SPA route segments across the platform.
 * Helpdesk uses path-based routing under /:slug/, so these would
 * shadow its login/register/verify/tickets pages.  Other apps may
 * add reserved segments here as needed.
 */
const RESERVED_ORG_SLUGS = new Set([
  'login',
  'register',
  'verify',
  'tickets',
  'admin',
  'api',
  'auth',
  'health',
  'mcp',
  'files',
  'static',
  'assets',
]);

/**
 * Count non-sentinel SuperUsers. The migration-time sentinel at
 * `system-bootstrap@bigbluebam.internal` has password_hash '!' (unloginable);
 * we exclude it so a fresh DB correctly reports zero real SuperUsers.
 */
export async function countRealSuperusers(): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(users)
    .where(
      and(
        eq(users.is_superuser, true),
        sql`${users.password_hash} IS DISTINCT FROM '!'`,
      ),
    );
  return row?.count ?? 0;
}

export class BootstrapAlreadyCompleteError extends Error {
  constructor() {
    super('A SuperUser already exists. Bootstrap is not available.');
    this.name = 'BootstrapAlreadyCompleteError';
  }
}

/**
 * First-run bootstrap. Creates the very first real SuperUser, org, and
 * membership atomically. Refuses if a real SuperUser already exists
 * (the sentinel does not count).
 */
export async function bootstrap(data: BootstrapInput, meta?: SessionMetadata) {
  const existingCount = await countRealSuperusers();
  if (existingCount > 0) {
    throw new BootstrapAlreadyCompleteError();
  }

  const passwordHash = await argon2.hash(data.password);
  const orgSlug = slugify(data.org_name);

  if (RESERVED_ORG_SLUGS.has(orgSlug)) {
    throw new Error(
      `The organization name "${data.org_name}" produces a reserved slug ("${orgSlug}"). ` +
      'Please choose a different organization name.',
    );
  }

  const result = await db.transaction(async (tx) => {
    // Re-check inside the transaction to close the race between two
    // simultaneous bootstrap attempts.
    const [txCount] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(users)
      .where(
        and(
          eq(users.is_superuser, true),
          sql`${users.password_hash} IS DISTINCT FROM '!'`,
        ),
      );
    if ((txCount?.count ?? 0) > 0) {
      throw new BootstrapAlreadyCompleteError();
    }

    const [org] = await tx
      .insert(organizations)
      .values({
        name: data.org_name,
        slug: orgSlug,
      })
      .returning();

    const [user] = await tx
      .insert(users)
      .values({
        org_id: org!.id,
        email: data.email,
        display_name: data.display_name,
        password_hash: passwordHash,
        is_superuser: true,
      })
      .returning();

    await tx.insert(organizationMemberships).values({
      user_id: user!.id,
      org_id: org!.id,
      is_default: true,
    });
    // Wave E.F: role is stored in account_group_memberships.
    await setUserOrgRole(user!.id, org!.id, 'owner', {}, tx);
    await seedDefaultPriorities(tx, org!.id);

    const session = await createSessionInTx(tx, user!.id, meta);

    return { org: org!, user: user!, session };
  });

  return result;
}

/**
 * A fresh token for confirming that the account holder receives mail at the
 * account's address. Stored in users.email_verification_token with
 * pending_email left NULL (an email-change token always has pending_email
 * set), and redeemed by POST /auth/verify-email/:token.
 */
export function newEmailVerificationToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Public self-signup. The account starts with email_verified = false: the
 * registrant has not yet shown they receive mail at the address. Until they
 * redeem the returned verificationToken (sent to them by email), the account
 * cannot accept an invitation into another organization.
 */
export async function register(data: RegisterInput, meta?: SessionMetadata) {
  const passwordHash = await argon2.hash(data.password);
  const verificationToken = newEmailVerificationToken();
  const orgSlug = slugify(data.org_name);

  if (RESERVED_ORG_SLUGS.has(orgSlug)) {
    throw new Error(
      `The organization name "${data.org_name}" produces a reserved slug ("${orgSlug}"). ` +
      'Please choose a different organization name.',
    );
  }

  const result = await db.transaction(async (tx) => {
    const [org] = await tx
      .insert(organizations)
      .values({
        name: data.org_name,
        slug: orgSlug,
      })
      .returning();

    const [user] = await tx
      .insert(users)
      .values({
        org_id: org!.id,
        email: data.email,
        display_name: data.display_name,
        password_hash: passwordHash,
        email_verified: false,
        email_verification_token: verificationToken,
        email_verification_sent_at: new Date(),
      })
      .returning();

    await tx.insert(organizationMemberships).values({
      user_id: user!.id,
      org_id: org!.id,
      is_default: true,
    });
    // Wave E.F: role lives in account_group_memberships.
    await setUserOrgRole(user!.id, org!.id, 'owner', {}, tx);
    await seedDefaultPriorities(tx, org!.id);

    const session = await createSessionInTx(tx, user!.id, meta);

    return { org: org!, user: user!, session };
  });

  return { ...result, verificationToken };
}

/**
 * Mark the account's current address as confirmed. Used when a signup
 * confirmation link is redeemed. Does nothing while an email change is in
 * flight (pending_email set): the token column then holds the change token.
 */
export async function confirmAccountEmail(userId: string): Promise<void> {
  await db
    .update(users)
    .set(currentAddressConfirmedSet())
    .where(and(eq(users.id, userId), isNull(users.pending_email)));
}

/**
 * An operator (SuperUser action or `cli verify-email`) confirms the account's
 * current address by hand, for installs that cannot deliver the
 * confirmation email. A pending email change is left as it is. Returns the
 * account's address, or null when there is no such account.
 */
export async function markCurrentAddressConfirmed(
  userId: string,
): Promise<{ id: string; email: string } | null> {
  const [row] = await db
    .update(users)
    .set(currentAddressConfirmedSet())
    .where(eq(users.id, userId))
    .returning({ id: users.id, email: users.email });
  return row ?? null;
}

export type ReissueEmailVerificationResult =
  | { status: 'issued'; token: string }
  | { status: 'already_verified' }
  /** The current address is unconfirmed and a change to `pending_email` is
   *  in flight: the link that matters is the one mailed to that address. */
  | { status: 'change_pending'; pending_email: string }
  | { status: 'not_found' };

/**
 * Issue a new signup confirmation token for an account whose current address
 * is not confirmed yet, or report why there is nothing to send.
 */
export async function reissueEmailVerificationToken(
  userId: string,
  attempt = 0,
): Promise<ReissueEmailVerificationResult> {
  const [current] = await db
    .select({ email_verified: users.email_verified, pending_email: users.pending_email })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!current) return { status: 'not_found' };
  if (current.email_verified) return { status: 'already_verified' };
  if (current.pending_email) return { status: 'change_pending', pending_email: current.pending_email };

  const token = newEmailVerificationToken();
  const updated = await db
    .update(users)
    .set({
      email_verification_token: token,
      email_verification_sent_at: new Date(),
      updated_at: new Date(),
    })
    .where(
      and(
        eq(users.id, userId),
        eq(users.email_verified, false),
        isNull(users.pending_email),
      ),
    )
    .returning({ id: users.id });
  if (updated.length > 0) return { status: 'issued', token };
  // The row changed between the read and the write; report its new state.
  if (attempt === 0) return reissueEmailVerificationToken(userId, 1);
  throw new Error('email verification token could not be reissued');
}

export async function login(
  email: string,
  password: string,
  _totpCode?: string,
  meta?: SessionMetadata,
): Promise<{ user: typeof users.$inferSelect; session: typeof sessions.$inferSelect }>;
export async function login(
  email: string,
  password: string,
  _totpCode: string | undefined,
  meta: SessionMetadata | undefined,
  device: DeviceInfo,
): Promise<{ user: typeof users.$inferSelect; session: typeof sessions.$inferSelect; deviceToken: string }>;
/**
 * Verify credentials and open a session. With `device`, the session is a
 * device (Bearer) session and the raw token is returned once as deviceToken;
 * otherwise it is a web (cookie) session.
 */
export async function login(
  email: string,
  password: string,
  _totpCode?: string,
  meta?: SessionMetadata,
  device?: DeviceInfo,
) {
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.email, email))
    .limit(1);

  if (!user || !user.password_hash) {
    // Burn the same amount of CPU as a real argon2.verify() would, so that
    // response time cannot be used to distinguish "user does not exist" from
    // "user exists but password is wrong" (email enumeration defense).
    const dummyHash = await getDummyPasswordHash();
    await argon2.verify(dummyHash, password);
    throw new AuthError('INVALID_CREDENTIALS', 'Invalid email or password', 401, 'user_not_found');
  }

  if (!user.is_active) {
    throw new AuthError('ACCOUNT_DISABLED', 'Account is disabled', 401, 'account_disabled');
  }

  const valid = await argon2.verify(user.password_hash, password);
  if (!valid) {
    throw new AuthError('INVALID_CREDENTIALS', 'Invalid email or password', 401, 'invalid_password');
  }

  // Org-context consistency with resolveOrgContext (plugins/auth.ts). That
  // resolver — which every authenticated request runs — resolves the active
  // org as a membership in a NON-deleted org; with none it throws 403
  // ("User has no active organization memberships"). users.org_id (the home
  // org) is not membership and is not consulted: a member removed from their
  // home org keeps it. Login historically skipped this, so a user with no
  // live membership could log in (200) yet 403 on every subsequent call, and
  // the SPA, which treats that 403 as "unauthenticated", bounced them straight
  // back to login. Mirror the resolver here so login and the session agree:
  // reject up front with a clear message instead of minting a session that
  // can't do anything.
  const [activeMembership] = await db
    .select({ org_id: organizationMemberships.org_id })
    .from(organizationMemberships)
    .innerJoin(organizations, eq(organizations.id, organizationMemberships.org_id))
    .where(and(eq(organizationMemberships.user_id, user.id), isNull(organizations.deleted_at)))
    .limit(1);
  if (!activeMembership) {
    throw new AuthError(
      'NO_ACTIVE_ORG',
      'Your account is not attached to an active organization. Contact an administrator.',
      403,
      'no_active_org',
    );
  }

  let session: typeof sessions.$inferSelect;
  let deviceToken: string | undefined;
  if (device) {
    const created = await createDeviceSession(user.id, device, meta);
    session = created.session;
    deviceToken = created.token;
  } else {
    session = await createSession(user.id, meta);
  }

  // Update last_seen_at
  await db
    .update(users)
    .set({ last_seen_at: new Date() })
    .where(eq(users.id, user.id));

  return deviceToken ? { user, session, deviceToken } : { user, session };
}

export async function logout(sessionId: string) {
  await db.delete(sessions).where(eq(sessions.id, sessionId));
}

/**
 * Persist an `active_org_id` on the given session. Used by /auth/switch-org
 * to record which org the user has asked to operate in — the auth plugin
 * reads this on every subsequent request and scopes the request to that
 * org (subject to membership verification).
 *
 * Pass `null` to clear it (revert to the user's default-membership org).
 */
export async function setSessionActiveOrgId(sessionId: string, orgId: string | null) {
  await db
    .update(sessions)
    .set({ active_org_id: orgId })
    .where(eq(sessions.id, sessionId));
}

export async function createSession(userId: string, meta?: SessionMetadata) {
  const sessionId = nanoid(48);
  const expiresAt = new Date(Date.now() + env.SESSION_TTL_SECONDS * 1000);

  const [session] = await db
    .insert(sessions)
    .values({
      id: sessionId,
      user_id: userId,
      expires_at: expiresAt,
      data: {},
      ip_address: meta?.ipAddress ?? null,
      user_agent: truncateUserAgent(meta?.userAgent ?? null),
    })
    .returning();

  return session!;
}

async function createSessionInTx(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  userId: string,
  meta?: SessionMetadata,
) {
  const sessionId = nanoid(48);
  const expiresAt = new Date(Date.now() + env.SESSION_TTL_SECONDS * 1000);

  const [session] = await tx
    .insert(sessions)
    .values({
      id: sessionId,
      user_id: userId,
      expires_at: expiresAt,
      data: {},
      ip_address: meta?.ipAddress ?? null,
      user_agent: truncateUserAgent(meta?.userAgent ?? null),
    })
    .returning();

  return session!;
}

export async function getUserById(userId: string) {
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  return user ?? null;
}

export async function updateProfile(userId: string, data: UpdateProfileInput) {
  const [user] = await db
    .update(users)
    .set({
      ...data,
      updated_at: new Date(),
    })
    .where(eq(users.id, userId))
    .returning();

  return user ?? null;
}

export class AuthError extends Error {
  code: string;
  statusCode: number;
  failureReason: LoginFailureReason | null;

  constructor(
    code: string,
    message: string,
    statusCode = 401,
    failureReason: LoginFailureReason | null = null,
  ) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.statusCode = statusCode;
    this.failureReason = failureReason;
  }
}
