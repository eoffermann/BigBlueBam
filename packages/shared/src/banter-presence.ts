/**
 * Banter presence: one effective status per user, the same in every API
 * response, WebSocket event and the worker's transition sweep.
 *
 * - An explicit status the user chose (banter_user_presence.status) that is
 *   'dnd', 'in_call' or 'idle' (Away) sticks until the user picks 'online'
 *   (Active) or 'offline'. Activity never clears it.
 * - Otherwise the status comes from activity (users.last_seen_at): online
 *   under 5 minutes, idle under 30, else offline.
 * - Custom status text and emoji come from banter_user_presence whatever the
 *   status.
 *
 * Activity is bumped at most every PRESENCE_ACTIVITY_BUMP_MS so an active
 * user never ages past the online threshold between bumps.
 */

export type BanterPresenceStatus = 'online' | 'idle' | 'in_call' | 'dnd' | 'offline';

export const BANTER_PRESENCE_STATUSES: readonly BanterPresenceStatus[] = [
  'online',
  'idle',
  'in_call',
  'dnd',
  'offline',
];

/** Explicit statuses that persist until the user picks 'online' or 'offline'. */
export const STICKY_PRESENCE_STATUSES: readonly BanterPresenceStatus[] = ['dnd', 'in_call', 'idle'];

export const PRESENCE_ONLINE_MS = 5 * 60 * 1000;
export const PRESENCE_IDLE_MS = 30 * 60 * 1000;
export const PRESENCE_ACTIVITY_BUMP_MS = 2 * 60 * 1000;

export function isStickyPresence(status: string | null | undefined): boolean {
  return !!status && (STICKY_PRESENCE_STATUSES as readonly string[]).includes(status);
}

/** Status from activity alone. */
export function activityPresence(
  lastSeenAt: Date | string | null | undefined,
  now: Date,
): 'online' | 'idle' | 'offline' {
  if (!lastSeenAt) return 'offline';
  const age = now.getTime() - new Date(lastSeenAt).getTime();
  if (age < PRESENCE_ONLINE_MS) return 'online';
  if (age < PRESENCE_IDLE_MS) return 'idle';
  return 'offline';
}

export function effectivePresence(
  input: { explicit_status: string | null | undefined; last_seen_at: Date | string | null | undefined },
  now: Date,
): BanterPresenceStatus {
  if (isStickyPresence(input.explicit_status)) return input.explicit_status as BanterPresenceStatus;
  return activityPresence(input.last_seen_at, now);
}

/** What every presence-returning API and presence.changed carry. */
export interface PresenceView {
  user_id: string;
  status: BanterPresenceStatus;
  custom_status_text: string | null;
  custom_status_emoji: string | null;
  in_call_channel_id: string | null;
  /** ISO time of the user's last activity, or null if never seen. */
  last_seen_at: string | null;
}

export function presenceView(
  row: {
    user_id: string;
    explicit_status: string | null | undefined;
    custom_status_text?: string | null;
    custom_status_emoji?: string | null;
    in_call_channel_id?: string | null;
    last_seen_at: Date | string | null | undefined;
  },
  now: Date,
): PresenceView {
  const status = effectivePresence(row, now);
  return {
    user_id: row.user_id,
    status,
    custom_status_text: row.custom_status_text ?? null,
    custom_status_emoji: row.custom_status_emoji ?? null,
    in_call_channel_id: status === 'in_call' ? (row.in_call_channel_id ?? null) : null,
    last_seen_at: row.last_seen_at ? new Date(row.last_seen_at).toISOString() : null,
  };
}
