import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Building2, Check, Loader2, Mail, X } from 'lucide-react';
import { ApiError } from '@/lib/api';
import { orgInvitationsApi, type MyOrgInvitation } from '@/lib/api/org-invitations';
import { useAuthStore } from '@/stores/auth.store';

interface OrgInvitationsPageProps {
  onNavigate: (path: string) => void;
}

/**
 * /b3/invitations: organizations that invited the signed-in account.
 * Joining happens only here: the invitee accepts (or declines) while signed
 * in as themselves. The invitation email links to this page.
 */
export function OrgInvitationsPage({ onNavigate }: OrgInvitationsPageProps) {
  const queryClient = useQueryClient();
  const fetchMe = useAuthStore((s) => s.fetchMe);

  const { data, isLoading, error } = useQuery({
    queryKey: ['me', 'org-invitations'],
    queryFn: () => orgInvitationsApi.listMine(),
  });
  const invitations = data?.data ?? [];

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ['me', 'org-invitations'] });
    await queryClient.invalidateQueries({ queryKey: ['auth', 'orgs'] });
  };

  const accept = useMutation({
    mutationFn: (id: string) => orgInvitationsApi.accept(id),
    onSuccess: async () => {
      await refresh();
      await fetchMe();
    },
  });
  const decline = useMutation({
    mutationFn: (id: string) => orgInvitationsApi.decline(id),
    onSuccess: refresh,
  });

  const actionError = (accept.error ?? decline.error) as unknown;
  const actionErrorMessage =
    actionError instanceof ApiError
      ? actionError.message
      : actionError
        ? 'Something went wrong. Please try again.'
        : null;

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950 px-4 py-12">
      <div className="mx-auto w-full max-w-xl">
        <div className="flex items-center gap-3 mb-6">
          <div className="flex items-center justify-center h-10 w-10 rounded-xl bg-primary-600 text-white">
            <Mail className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-100">
              Organization invitations
            </h1>
            <p className="text-sm text-zinc-500">
              You join an organization only when you accept its invitation.
            </p>
          </div>
        </div>

        {actionErrorMessage && (
          <div className="mb-4 rounded-lg border border-amber-200 dark:border-amber-900/50 bg-amber-50 dark:bg-amber-950/30 p-3 text-sm text-amber-900 dark:text-amber-200">
            {actionErrorMessage}
          </div>
        )}
        {accept.isSuccess && (
          <div className="mb-4 rounded-lg border border-emerald-200 dark:border-emerald-900/50 bg-emerald-50 dark:bg-emerald-950/30 p-3 text-sm text-emerald-900 dark:text-emerald-200">
            Invitation accepted. The organization now appears in your organization switcher.
          </div>
        )}

        <div className="bg-white dark:bg-zinc-900 rounded-xl shadow-sm border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-100 dark:divide-zinc-800">
          {isLoading ? (
            <div className="flex items-center justify-center py-10">
              <Loader2 className="h-5 w-5 animate-spin text-primary-500" />
            </div>
          ) : error ? (
            <p className="p-6 text-sm text-red-600 dark:text-red-400">
              Could not load your invitations.
            </p>
          ) : invitations.length === 0 ? (
            <p className="p-6 text-sm text-zinc-500">You have no pending invitations.</p>
          ) : (
            invitations.map((inv) => (
              <InvitationRow
                key={inv.id}
                invitation={inv}
                busy={accept.isPending || decline.isPending}
                onAccept={() => accept.mutate(inv.id)}
                onDecline={() => decline.mutate(inv.id)}
              />
            ))
          )}
        </div>

        <button
          type="button"
          onClick={() => onNavigate('/')}
          className="mt-6 text-sm text-primary-600 hover:text-primary-700"
        >
          Back to BigBlueBam
        </button>
      </div>
    </div>
  );
}

function InvitationRow({
  invitation,
  busy,
  onAccept,
  onDecline,
}: {
  invitation: MyOrgInvitation;
  busy: boolean;
  onAccept: () => void;
  onDecline: () => void;
}) {
  const expires = new Date(invitation.expires_at).toLocaleDateString();
  return (
    <div className="flex items-center gap-4 p-4">
      <Building2 className="h-5 w-5 text-zinc-400 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="font-medium text-zinc-900 dark:text-zinc-100 truncate">
          {invitation.org_name}
        </div>
        <div className="text-xs text-zinc-500">
          Role: <span className="capitalize">{invitation.role}</span>
          {invitation.invited_by_name ? ` · invited by ${invitation.invited_by_name}` : ''}
          {` · expires ${expires}`}
        </div>
      </div>
      <button
        type="button"
        disabled={busy}
        onClick={onDecline}
        className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 dark:border-zinc-700 px-3 py-1.5 text-sm text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50"
      >
        <X className="h-4 w-4" />
        Decline
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={onAccept}
        className="inline-flex items-center gap-1 rounded-lg bg-primary-600 hover:bg-primary-700 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
      >
        <Check className="h-4 w-4" />
        Accept
      </button>
    </div>
  );
}
