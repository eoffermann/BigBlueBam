import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useChannelStore } from '@/stores/channel.store';

interface MessageLike {
  id: string;
  created_at: string;
  thread_parent_id?: string | null;
}

/**
 * The newest top-level message (thread replies excluded, since the server's
 * unread count ignores them), or null for an empty channel.
 */
export function newestTopLevelMessageId(messages: readonly MessageLike[]): string | null {
  let newest: MessageLike | null = null;
  for (const m of messages) {
    if (m.thread_parent_id) continue;
    if (!newest || new Date(m.created_at).getTime() > new Date(newest.created_at).getTime()) {
      newest = m;
    }
  }
  return newest?.id ?? null;
}

/**
 * Mark the open channel read up to its newest top-level message whenever that
 * changes while the tab is visible (and again when the tab becomes visible).
 * Web Banter never called mark-read before, so the server cursor and the
 * shared notifications bell never cleared from the web.
 */
export function useMarkChannelRead(channelId: string, messages: readonly MessageLike[]) {
  const queryClient = useQueryClient();
  const clearUnread = useChannelStore((s) => s.clearUnread);
  const lastMarked = useRef<string | null>(null);
  const newest = newestTopLevelMessageId(messages);

  useEffect(() => {
    if (!channelId || !newest) return;

    const mark = () => {
      if (document.visibilityState !== 'visible' || lastMarked.current === newest) return;
      lastMarked.current = newest;
      clearUnread(channelId);
      api
        .post(`/channels/${channelId}/mark-read`, { message_id: newest })
        .then(() => {
          queryClient.invalidateQueries({ queryKey: ['unread-counts'] });
          queryClient.invalidateQueries({ queryKey: ['channels'] });
        })
        .catch(() => {
          // Retry on the next change or visibility event.
          lastMarked.current = null;
        });
    };

    const timer = setTimeout(mark, 500);
    document.addEventListener('visibilitychange', mark);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', mark);
    };
  }, [channelId, newest, clearUnread, queryClient]);
}
