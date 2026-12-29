/**
 * Banter per-channel notification levels: one rule for the in-app bell
 * (banter-api notify.ts) and, later, push (worker), so web and mobile agree.
 *
 * A membership has `is_muted` and `notifications` ('default' | 'all' |
 * 'mentions' | 'none'); the user has a global `default_notification_level`
 * ('all' | 'mentions' | 'none', default 'mentions') in Banter preferences.
 *
 * Effective level: muted → 'none'; otherwise the channel's level, with
 * 'default' meaning the user's global level.
 *
 * The bell only ever carries directed events (mentions, DMs, thread replies),
 * so 'all' and 'mentions' both allow them and 'none' suppresses them. 'all'
 * matters for push, where it means every message.
 */

export const CHANNEL_NOTIFICATION_LEVELS = ['default', 'all', 'mentions', 'none'] as const;
export type ChannelNotificationLevel = (typeof CHANNEL_NOTIFICATION_LEVELS)[number];

export const USER_NOTIFICATION_LEVELS = ['all', 'mentions', 'none'] as const;
export type UserNotificationLevel = (typeof USER_NOTIFICATION_LEVELS)[number];

/** Banter's default when the user has no preference row. */
export const DEFAULT_USER_NOTIFICATION_LEVEL: UserNotificationLevel = 'mentions';

function asUserLevel(v: unknown): UserNotificationLevel | null {
  return typeof v === 'string' && (USER_NOTIFICATION_LEVELS as readonly string[]).includes(v)
    ? (v as UserNotificationLevel)
    : null;
}

export function effectiveChannelNotificationLevel(opts: {
  is_muted: boolean;
  /** The membership's `notifications` column; unknown values mean 'default'. */
  channel_level: string | null | undefined;
  /** The user's `default_notification_level`; missing means the Banter default. */
  user_default: string | null | undefined;
}): UserNotificationLevel {
  if (opts.is_muted) return 'none';
  return (
    asUserLevel(opts.channel_level) ??
    asUserLevel(opts.user_default) ??
    DEFAULT_USER_NOTIFICATION_LEVEL
  );
}

export type BanterBellCategory = 'mention' | 'dm' | 'thread_reply';

/** Whether a directed bell notification may be written at this level. */
export function bellAllows(_category: BanterBellCategory, level: UserNotificationLevel): boolean {
  return level !== 'none';
}
