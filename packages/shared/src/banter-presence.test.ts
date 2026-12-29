import { describe, expect, it } from 'vitest';
import { activityPresence, effectivePresence, isStickyPresence, presenceView } from './banter-presence.js';

const NOW = new Date('2026-12-28T12:00:00Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);

describe('activityPresence', () => {
  it('online under 5 min, idle under 30, else offline', () => {
    expect(activityPresence(ago(4), NOW)).toBe('online');
    expect(activityPresence(ago(6), NOW)).toBe('idle');
    expect(activityPresence(ago(31), NOW)).toBe('offline');
    expect(activityPresence(null, NOW)).toBe('offline');
  });
});

describe('effectivePresence', () => {
  it('sticky explicit statuses win over activity', () => {
    for (const s of ['dnd', 'in_call', 'idle']) {
      expect(isStickyPresence(s)).toBe(true);
      expect(effectivePresence({ explicit_status: s, last_seen_at: ago(1) }, NOW)).toBe(s);
      expect(effectivePresence({ explicit_status: s, last_seen_at: ago(600) }, NOW)).toBe(s);
    }
  });

  it("explicit 'online' / 'offline' (or none) defer to activity", () => {
    expect(effectivePresence({ explicit_status: 'online', last_seen_at: ago(40) }, NOW)).toBe('offline');
    expect(effectivePresence({ explicit_status: 'offline', last_seen_at: ago(1) }, NOW)).toBe('online');
    expect(effectivePresence({ explicit_status: null, last_seen_at: ago(10) }, NOW)).toBe('idle');
  });
});

describe('presenceView', () => {
  it('carries custom status always and the call channel only while in a call', () => {
    expect(
      presenceView(
        {
          user_id: 'u',
          explicit_status: 'online',
          custom_status_text: 'Lunch',
          custom_status_emoji: '🍜',
          in_call_channel_id: 'c1',
          last_seen_at: ago(1),
        },
        NOW,
      ),
    ).toEqual({
      user_id: 'u',
      status: 'online',
      custom_status_text: 'Lunch',
      custom_status_emoji: '🍜',
      in_call_channel_id: null,
      last_seen_at: ago(1).toISOString(),
    });
    expect(
      presenceView({ user_id: 'u', explicit_status: 'in_call', in_call_channel_id: 'c1', last_seen_at: null }, NOW)
        .in_call_channel_id,
    ).toBe('c1');
  });
});
