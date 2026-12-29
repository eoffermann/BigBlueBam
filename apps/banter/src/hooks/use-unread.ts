import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useChannelStore } from '@/stores/channel.store';

/** GET /v1/me/unread: only channels with unread messages are listed. */
export interface UnreadSummary {
  total_unread: number;
  channels: { channel_id: string; unread_count: number }[];
}

type Counts = Record<string, { messages: number; mentions: number }>;

/**
 * Apply a server unread summary to the store's counts: set every listed
 * channel, and clear channels the store still counts but the server no longer
 * lists (they were read elsewhere). The server has no mention count.
 */
export function applyUnreadSummary(
  summary: UnreadSummary,
  current: Counts,
  setUnreadCount: (channelId: string, messages: number, mentions: number) => void,
  clearUnread: (channelId: string) => void,
): void {
  const listed = new Set<string>();
  for (const c of summary.channels) {
    listed.add(c.channel_id);
    setUnreadCount(c.channel_id, c.unread_count, 0);
  }
  for (const channelId of Object.keys(current)) {
    if (!listed.has(channelId)) clearUnread(channelId);
  }
}

/** Fetch and sync unread counts into the channel store */
export function useUnreadCounts() {
  const setUnreadCount = useChannelStore((s) => s.setUnreadCount);
  const clearUnread = useChannelStore((s) => s.clearUnread);

  const query = useQuery({
    queryKey: ['unread-counts'],
    // The route is /v1/me/unread; the old '/me/unreads' 404'd, so sidebar
    // badges never lit up.
    queryFn: () => api.get<{ data: UnreadSummary }>('/me/unread').then((r) => r.data),
    refetchInterval: 30000, // Poll every 30 seconds as a fallback
  });

  useEffect(() => {
    if (query.data) {
      applyUnreadSummary(
        query.data,
        useChannelStore.getState().unreadCounts,
        setUnreadCount,
        clearUnread,
      );
    }
  }, [query.data, setUnreadCount, clearUnread]);

  return query;
}
