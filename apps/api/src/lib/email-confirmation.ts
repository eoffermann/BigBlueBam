import { sql } from 'drizzle-orm';
import { users } from '../db/schema/users.js';

/**
 * users.email_verified describes the account's CURRENT address (users.email).
 * A pending email change (users.pending_email) does not touch it: the new
 * address is confirmed separately, by redeeming the link mailed to it, and
 * completeEmailVerification marks it confirmed when it becomes current.
 *
 * This is the one update that marks the current address confirmed. Every
 * path that does so uses it:
 *  - the signup confirmation link (confirmAccountEmail),
 *  - a password reset or onboarding link, which is only ever mailed to
 *    users.email (password-reset.service consumeToken),
 *  - an operator confirming it by hand (`cli verify-email`, and the
 *    SuperUser "Mark email confirmed" action).
 *
 * The verification token column is shared with the email-change flow, so a
 * token is only cleared when no change is pending.
 */
export function currentAddressConfirmedSet() {
  return {
    email_verified: true,
    email_verification_token: sql<
      string | null
    >`CASE WHEN ${users.pending_email} IS NULL THEN NULL ELSE ${users.email_verification_token} END`,
    email_verification_sent_at: sql<
      Date | null
    >`CASE WHEN ${users.pending_email} IS NULL THEN NULL ELSE ${users.email_verification_sent_at} END`,
    updated_at: new Date(),
  };
}
