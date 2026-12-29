import { beforeEach, describe, expect, it, vi } from 'vitest';

// emitNotification honours the recipient's per-channel settings: mute and
// the membership's `notifications` level ('default' follows the user's
// Banter default_notification_level). Each select answers in order:
// 1) users.notification_prefs, 2) the channel membership, 3) the user's
// Banter preferences.

const { execute, results } = vi.hoisted(() => ({
  execute: vi.fn(async () => undefined),
  results: [] as unknown[][],
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    execute,
    select: () => {
      const c = {
        from: () => c,
        where: () => c,
        limit: async () => results.shift() ?? [],
      };
      return c;
    },
  },
  connection: { end: vi.fn() },
}));

import { emitNotification } from '../src/lib/notify.js';

const base = {
  user_id: '11111111-1111-4111-8111-111111111111',
  org_id: '22222222-2222-4222-8222-222222222222',
  title: 'Alice mentioned you',
  body: 'hey',
  deep_link: '/banter/channels/general?message=m1',
  metadata: { channel_id: '33333333-3333-4333-8333-333333333333', message_id: 'm1' },
};

function setup(membership: Record<string, unknown> | null, defaultLevel?: string) {
  results.length = 0;
  results.push(
    [{ notification_prefs: {} }],
    membership ? [membership] : [],
    defaultLevel ? [{ default_notification_level: defaultLevel }] : [],
  );
}

beforeEach(() => {
  execute.mockClear();
});

describe('emitNotification and per-channel levels', () => {
  it('skips a muted channel, mentions included', async () => {
    setup({ is_muted: true, notifications: 'all' }, 'all');
    await emitNotification({ ...base, category: 'mention' });
    expect(execute).not.toHaveBeenCalled();
  });

  it("skips a channel set to 'none'", async () => {
    setup({ is_muted: false, notifications: 'none' }, 'all');
    await emitNotification({ ...base, category: 'thread_reply' });
    expect(execute).not.toHaveBeenCalled();
  });

  it("follows the user's default when the channel is 'default'", async () => {
    setup({ is_muted: false, notifications: 'default' }, 'none');
    await emitNotification({ ...base, category: 'dm' });
    expect(execute).not.toHaveBeenCalled();

    setup({ is_muted: false, notifications: 'default' }, 'mentions');
    await emitNotification({ ...base, category: 'dm' });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("an explicit channel level overrides a 'none' default", async () => {
    setup({ is_muted: false, notifications: 'mentions' }, 'none');
    await emitNotification({ ...base, category: 'mention' });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('still notifies when the recipient is not a channel member', async () => {
    setup(null);
    await emitNotification({ ...base, category: 'mention' });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('still notifies when there is no channel_id', async () => {
    results.length = 0;
    results.push([{ notification_prefs: {} }]);
    await emitNotification({ ...base, metadata: {}, category: 'mention' });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
