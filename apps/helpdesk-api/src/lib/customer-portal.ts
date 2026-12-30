/**
 * Customer portal scope: which org a helpdesk customer acts in.
 *
 * Rule: a helpdesk customer (helpdesk_users row) belongs to exactly one
 * portal, the org in helpdesk_users.org_id that they registered with. Every
 * customer request acts in that org and no other:
 *   - when the request names a portal (X-Org-Slug, resolved by
 *     middleware/resolve-tenant.ts), it must be the customer's own org;
 *   - when it names none, the customer's own org is used;
 *   - a customer with no org (rows from before org scoping) acts in none
 *     and must register again on their org's portal.
 * Tickets are filed only into a portal that is enabled (the org has a
 * helpdesk_settings row) and only into one of its open projects (not
 * archived; resolve-tenant only resolves such a project slug).
 *
 * Applied by plugins/auth.ts requireHelpdeskAuth (every signed-in customer
 * route) and again by POST /helpdesk/tickets before it writes anything.
 */

export interface CustomerOrgSource {
  org_id?: string | null;
}

export type CustomerPortalDecision =
  | { ok: true; orgId: string }
  | { ok: false; status: 403; code: string; message: string };

export function customerPortalOrg(
  customer: CustomerOrgSource,
  requestedOrgId: string | null | undefined,
): CustomerPortalDecision {
  const own = customer.org_id ?? null;
  if (!own) {
    return {
      ok: false,
      status: 403,
      code: 'CUSTOMER_ORG_REQUIRED',
      message:
        "This account is not linked to a helpdesk portal. Register again on your organization's helpdesk page.",
    };
  }
  if (requestedOrgId && requestedOrgId !== own) {
    return {
      ok: false,
      status: 403,
      code: 'WRONG_HELPDESK_PORTAL',
      message:
        "This account belongs to a different helpdesk portal. Sign in on your own organization's helpdesk page.",
    };
  }
  return { ok: true, orgId: own };
}

// HB-17: deployment-level switch for email verification. Default false for
// dev; production deployments should set REQUIRE_EMAIL_VERIFICATION=true.
// Verification is required only when this switch AND the portal's
// helpdesk_settings.require_email_verification are both on.
const REQUIRE_EMAIL_VERIFICATION =
  (process.env.REQUIRE_EMAIL_VERIFICATION ?? 'false').toLowerCase() === 'true';

/**
 * True when this customer must verify their email before signing in or
 * filing tickets on the portal whose settings are given.
 */
export function customerNeedsEmailVerification(
  customer: { email_verified: boolean },
  portalSettings: { require_email_verification: boolean } | null | undefined,
): boolean {
  return (
    REQUIRE_EMAIL_VERIFICATION &&
    portalSettings?.require_email_verification === true &&
    !customer.email_verified
  );
}
