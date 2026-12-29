import { useQuery } from '@tanstack/react-query';
import { Mail } from 'lucide-react';
import { useAuthStore } from '@/stores/auth.store';
import { orgInvitationsApi } from '@/lib/api/org-invitations';

/**
 * Header chip shown when the signed-in account has open organization
 * invitations. Clicking it opens /b3/invitations to accept or decline.
 * Renders nothing when there are none.
 */
export function PendingInvitationsChip({ onNavigate }: { onNavigate: (path: string) => void }) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const { data } = useQuery({
    queryKey: ['me', 'org-invitations'],
    queryFn: () => orgInvitationsApi.listMine(),
    enabled: isAuthenticated,
    staleTime: 60_000,
  });
  const count = data?.data.length ?? 0;
  if (count === 0) return null;
  return (
    <button
      type="button"
      onClick={() => onNavigate('/invitations')}
      className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm text-primary-700 bg-primary-50 hover:bg-primary-100 dark:text-primary-300 dark:bg-primary-900/30 dark:hover:bg-primary-900/50"
      title="You have organization invitations to answer"
    >
      <Mail className="h-4 w-4" />
      {count === 1 ? '1 invitation' : `${count} invitations`}
    </button>
  );
}
