import { api } from '@/lib/api';

/** An invitation for the signed-in account to join an organization. */
export interface MyOrgInvitation {
  id: string;
  org_id: string;
  org_name: string;
  org_slug: string;
  role: string;
  invited_by_name: string | null;
  created_at: string;
  expires_at: string;
}

/**
 * Invitations addressed to the signed-in account. Inviting an email that
 * already has an account records one of these; the account joins the org
 * only when its owner accepts here.
 */
export const orgInvitationsApi = {
  /**
   * `email_verification_required` is true when the signed-in account has not
   * confirmed its email address yet; such an account sees no invitations.
   */
  listMine(): Promise<{ data: MyOrgInvitation[]; email_verification_required?: boolean }> {
    return api.get('/me/org-invitations');
  },
  /**
   * Mail a new confirmation link to the signed-in account's own address.
   * `pending_email` is set when the address is unconfirmed and a change to
   * that address is in flight: the link that counts was mailed there.
   */
  resendConfirmation(): Promise<{
    data: { already_verified: boolean; email_sent: boolean; pending_email: string | null };
  }> {
    return api.post('/auth/resend-verification', {});
  },
  accept(id: string): Promise<{ data: { org_id: string; role: string; projects_added: string[] } }> {
    return api.post(`/me/org-invitations/${id}/accept`, {});
  },
  decline(id: string): Promise<{ data: { id: string; declined: true } }> {
    return api.post(`/me/org-invitations/${id}/decline`, {});
  },
};
