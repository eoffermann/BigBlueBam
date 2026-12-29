import { useEffect, useRef } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ws } from '@/lib/websocket';
import { useAuthStore } from '@/stores/auth.store';

/** How often an active tab reports activity (matches the server's bump throttle). */
export const PRESENCE_HEARTBEAT_MS = 2 * 60 * 1000;

/** What presence.changed and every presence-returning API carry. */
export interface PresenceView {
  user_id: string;
  status: 'online' | 'idle' | 'in_call' | 'dnd' | 'offline';
  custom_status_text: string | null;
  custom_status_emoji: string | null;
  in_call_channel_id: string | null;
  last_seen_at: string | null;
}

function patchPerson<T>(item: T, view: PresenceView): T {
  if (!item || typeof item !== 'object') return item;
  const rec = item as Record<string, unknown>;
  const fields = {
    presence: view.status,
    last_seen_at: view.last_seen_at,
    custom_status_text: view.custom_status_text,
    custom_status_emoji: view.custom_status_emoji,
  };
  // A channel-member row.
  if (rec.user_id === view.user_id && 'presence' in rec) return { ...rec, ...fields } as T;
  // A channel whose DM counterparty changed.
  const other = rec.dm_other_participant as Record<string, unknown> | null | undefined;
  if (other && other.id === view.user_id) {
    return { ...rec, dm_other_participant: { ...other, ...fields } } as T;
  }
  return item;
}

/**
 * Apply a presence.changed event to every cached channel list, single
 * channel and member list, so dots and labels update without a refetch.
 * Entries that do not mention the user are returned unchanged (same
 * reference), so nothing else re-renders.
 */
export function applyPresenceChange(queryClient: QueryClient, view: PresenceView): void {
  queryClient.setQueriesData({ queryKey: ['channels'] }, (old: unknown) => {
    if (Array.isArray(old)) {
      let changed = false;
      const next = old.map((item) => {
        const p = patchPerson(item, view);
        if (p !== item) changed = true;
        return p;
      });
      return changed ? next : old;
    }
    return patchPerson(old, view);
  });
}

/**
 * Presence for the signed-in user and everyone else in view:
 * - While the user interacts with the tab, send a status-less
 *   `presence.update` heartbeat at most every PRESENCE_HEARTBEAT_MS. The
 *   server ages a quiet user to idle (5 min) and offline (30 min) on its own,
 *   and never overrides a status the user chose (Away, Do not disturb).
 * - Apply `presence.changed` events to the cached channel and member lists.
 */
export function usePresence() {
  const user = useAuthStore((s) => s.user);
  const queryClient = useQueryClient();
  const lastBeat = useRef(0);

  useEffect(() => {
    if (!user) return;

    const beat = () => {
      const now = Date.now();
      if (now - lastBeat.current < PRESENCE_HEARTBEAT_MS) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      lastBeat.current = now;
      ws.sendMessage({ type: 'presence.update' });
    };

    beat();
    const events = ['mousemove', 'keydown', 'mousedown', 'touchstart', 'scroll', 'visibilitychange'];
    for (const event of events) {
      window.addEventListener(event, beat, { passive: true });
    }
    const unsub = ws.on('presence.changed', (event) => {
      const view = event.payload as PresenceView | undefined;
      if (view?.user_id) applyPresenceChange(queryClient, view);
    });

    return () => {
      for (const event of events) {
        window.removeEventListener(event, beat);
      }
      unsub();
    };
  }, [user, queryClient]);
}
