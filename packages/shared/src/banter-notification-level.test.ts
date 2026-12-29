import { describe, expect, it } from 'vitest';
import { bellAllows, effectiveChannelNotificationLevel } from './banter-notification-level.js';

describe('effectiveChannelNotificationLevel', () => {
  it('mute wins over everything', () => {
    expect(
      effectiveChannelNotificationLevel({ is_muted: true, channel_level: 'all', user_default: 'all' }),
    ).toBe('none');
  });

  it("an explicit channel level beats the user's default", () => {
    expect(
      effectiveChannelNotificationLevel({ is_muted: false, channel_level: 'none', user_default: 'all' }),
    ).toBe('none');
    expect(
      effectiveChannelNotificationLevel({ is_muted: false, channel_level: 'all', user_default: 'none' }),
    ).toBe('all');
  });

  it("'default' (or anything unknown) follows the user's default, then 'mentions'", () => {
    expect(
      effectiveChannelNotificationLevel({ is_muted: false, channel_level: 'default', user_default: 'none' }),
    ).toBe('none');
    expect(
      effectiveChannelNotificationLevel({ is_muted: false, channel_level: 'weird', user_default: 'all' }),
    ).toBe('all');
    expect(
      effectiveChannelNotificationLevel({ is_muted: false, channel_level: null, user_default: null }),
    ).toBe('mentions');
  });
});

describe('bellAllows', () => {
  it("allows directed events unless the level is 'none'", () => {
    for (const c of ['mention', 'dm', 'thread_reply'] as const) {
      expect(bellAllows(c, 'all')).toBe(true);
      expect(bellAllows(c, 'mentions')).toBe(true);
      expect(bellAllows(c, 'none')).toBe(false);
    }
  });
});
