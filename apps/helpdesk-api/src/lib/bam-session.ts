/**
 * Caller identity from a Bam session cookie (`session=`), for the agent
 * routes that accept one alongside their own agent auth. Helpdesk customer
 * sessions (`helpdesk_session=`) are a separate model and do not come here.
 *
 * The cookie only refines the identity the agent key already proved: it is
 * used when its user IS the key's user (resolveBamSessionIdentity's
 * keyUserId), and ignored otherwise. Either way the org is one the key user
 * is a member of, in the same order as apps/api, banter-api and the
 * satellite services (#518):
 *   1. X-Org-Id, if the user is a member of it (OrgMembershipError, a 403,
 *      if not)
 *   2. sessions.active_org_id (set by Bam's /auth/switch-org), if the user
 *      is still a member of it
 *   3. the default membership (is_default)
 *   4. the first membership (by joined_at)
 *   5. users.org_id, when the user has no memberships yet
 */
import type { FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * X-Org-Id named an org the caller is not a member of. Carries statusCode
 * and code so the shared error handler answers 403 FORBIDDEN in the
 * standard envelope.
 */
export class OrgMembershipError extends Error {
  readonly statusCode = 403;
  readonly code = 'FORBIDDEN';
  constructor(orgId: string) {
    super(`User is not a member of the requested organization: ${orgId}`);
    this.name = 'OrgMembershipError';
  }
}

/** The X-Org-Id header, if it is a well-formed UUID (malformed values are ignored). */
export function getRequestedOrgId(request: FastifyRequest): string | undefined {
  const header = request.headers['x-org-id'];
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string' || value.length !== 36 || !UUID_REGEX.test(value)) return undefined;
  return value;
}

export interface OrgChoiceInput {
  requestedOrgId: string | undefined;
  sessionActiveOrgId: string | null;
  /** The user's memberships, ordered by joined_at. */
  memberships: { org_id: string; is_default: boolean }[];
  fallbackOrgId: string | null;
}

/** Picks the org in the order above. Throws OrgMembershipError for a non-member X-Org-Id. */
export function chooseOrg(input: OrgChoiceInput): string | null {
  const { requestedOrgId, sessionActiveOrgId, memberships, fallbackOrgId } = input;
  // No memberships yet (pre-backfill): users.org_id, as resolveOrgContext
  // does in the other services.
  if (memberships.length === 0) return fallbackOrgId;
  if (requestedOrgId) {
    if (!memberships.some((m) => m.org_id === requestedOrgId)) {
      throw new OrgMembershipError(requestedOrgId);
    }
    return requestedOrgId;
  }
  if (sessionActiveOrgId && memberships.some((m) => m.org_id === sessionActiveOrgId)) {
    return sessionActiveOrgId;
  }
  const chosen = memberships.find((m) => m.is_default) ?? memberships[0];
  return chosen?.org_id ?? fallbackOrgId;
}

export interface BamSessionIdentity {
  userId: string;
  displayName: string | null;
  orgId: string | null;
}

function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return ((result as { rows?: T[] } | null)?.rows ?? []) as T[];
}

async function membershipsOf(userId: string): Promise<{ org_id: string; is_default: boolean }[]> {
  return rowsOf<{ org_id: string; is_default: boolean }>(
    await db.execute(
      sql`SELECT m.org_id, m.is_default
          FROM organization_memberships m
          WHERE m.user_id = ${userId}
          ORDER BY m.joined_at ASC`,
    ),
  );
}

/**
 * Resolve the Bam session cookie on this request for the agent key's user.
 * Returns null if there is no cookie or no key user, the session is missing
 * or expired, its user is inactive, its user is not the key's user, or the
 * lookup fails. Throws OrgMembershipError when X-Org-Id names an org the
 * user is not a member of.
 */
export async function resolveBamSessionIdentity(
  request: FastifyRequest,
  keyUserId: string | null,
): Promise<BamSessionIdentity | null> {
  const sessionCookie = request.cookies?.session;
  if (!sessionCookie || !keyUserId) return null;

  let session: { user_id: string; display_name: string | null; org_id: string | null; active_org_id: string | null } | undefined;
  let memberships: { org_id: string; is_default: boolean }[];
  try {
    session = rowsOf<NonNullable<typeof session>>(
      await db.execute(
        sql`SELECT u.id AS user_id, u.display_name, u.org_id, s.active_org_id
            FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.id = ${sessionCookie} AND s.expires_at > now() AND u.is_active = true
            LIMIT 1`,
      ),
    )[0];
    // A cookie for someone other than the key's user says nothing about
    // the caller: ignore it.
    if (!session || session.user_id !== keyUserId) return null;
    memberships = await membershipsOf(session.user_id);
  } catch {
    return null;
  }

  const orgId = chooseOrg({
    requestedOrgId: getRequestedOrgId(request),
    sessionActiveOrgId: session.active_org_id ?? null,
    memberships,
    fallbackOrgId: session.org_id ?? null,
  });
  return { userId: session.user_id, displayName: session.display_name ?? null, orgId };
}

/**
 * The org for a key user with no usable session cookie: the default
 * membership, then the first, then `fallbackOrgId` (the user's users.org_id)
 * when they have no memberships yet. Returns null if the lookup fails.
 */
export async function resolveKeyUserOrgId(
  userId: string,
  fallbackOrgId: string | null,
): Promise<string | null> {
  try {
    const memberships = await membershipsOf(userId);
    return chooseOrg({ requestedOrgId: undefined, sessionActiveOrgId: null, memberships, fallbackOrgId });
  } catch {
    return null;
  }
}
