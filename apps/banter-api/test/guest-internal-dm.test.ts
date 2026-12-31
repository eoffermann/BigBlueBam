import { describe, it, expect, vi, beforeEach } from 'vitest';

// The internal DM relay (used by Bureau's leave-a-note) follows the same
// guest rule as POST /v1/dm: a guest may only start a DM with someone they
// share a channel with. An existing DM stays usable, and members are
// unaffected.

const ORG = '00000000-0000-0000-0000-0000000000a1';
const GUEST = '00000000-0000-0000-0000-00000000aaaa';
const MEMBER = '00000000-0000-0000-0000-00000000bbbb';
const OWNER = '00000000-0000-0000-0000-00000000cccc';

const h = vi.hoisted(() => ({
  lookups: [] as string[],
  sender: '',
  guestIds: new Set<string>(),
  noGroupRow: new Set<string>(),
  shared: [] as string[],
  existingDm: false,
  channelInserts: 0,
  messageInserts: 0,
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    LOG_LEVEL: 'silent',
    BBB_PERMISSIONS_ENFORCE: 'warn',
    COOKIE_SECURE: false,
  },
}));

vi.mock('../src/services/realtime.js', () => ({ broadcastToChannel: vi.fn() }));
vi.mock('../src/lib/notify.js', () => ({
  dmDeepLink: () => '/banter/dm',
  emitNotification: vi.fn(async () => {}),
}));

vi.mock('../src/db/index.js', async () => {
  const schema: any = await import('../src/db/schema/index.js');
  function chain(result: () => unknown[], returning?: () => unknown[]) {
    const obj: any = {};
    obj.then = (resolve: Function, reject?: Function) =>
      Promise.resolve(result()).then(resolve as any, reject as any);
    for (const k of ['where', 'orderBy', 'innerJoin', 'leftJoin', 'limit', 'values', 'set', 'onConflictDoNothing']) {
      obj[k] = vi.fn().mockReturnValue(obj);
    }
    obj.returning = vi.fn(async () => (returning ? returning() : []));
    return obj;
  }
  const userRow = (id: string) => ({
    id,
    display_name: id.slice(-4),
    avatar_url: null,
    is_active: true,
    is_superuser: false,
    org_id: ORG,
  });
  return {
    db: {
      select: vi.fn(() => ({
        from: (t: unknown) => {
          if (t === schema.users) {
            // The service loads the sender, then the recipient.
            const id = h.lookups.shift();
            return chain(() => (id ? [userRow(id)] : []));
          }
          if (t === schema.accountGroupMemberships) {
            // Only the sender's org role is asked for. A sender in noGroupRow
            // has a membership but no org-scope group row.
            return chain(() =>
              h.noGroupRow.has(h.sender) ? [] : [{ role: h.guestIds.has(h.sender) ? 'guest' : 'member' }],
            );
          }
          if (t === schema.banterChannelMemberships) {
            return chain(() => (h.existingDm ? [{ channel_id: 'dm-1', user_id: OWNER }] : []));
          }
          return chain(() => []);
        },
      })),
      selectDistinct: vi.fn(() => ({
        from: () => chain(() => h.shared.map((user_id) => ({ user_id }))),
      })),
      insert: vi.fn((t: unknown) => {
        if (t === schema.banterChannels) h.channelInserts++;
        if (t === schema.banterMessages) h.messageInserts++;
        return chain(
          () => [],
          () => (t === schema.banterMessages ? [{ id: 'msg-1', channel_id: 'dm-new' }] : [{ id: 'dm-new' }]),
        );
      }),
      update: vi.fn(() => chain(() => [])),
      delete: vi.fn(),
      execute: vi.fn(async () => []),
    },
    connection: { end: vi.fn() },
  };
});

beforeEach(() => {
  h.guestIds = new Set();
  h.noGroupRow = new Set();
  h.shared = [];
  h.existingDm = false;
  h.channelInserts = 0;
  h.messageInserts = 0;
});

async function send(from: string, to: string) {
  const { sendInternalDm } = await import('../src/services/internal-dm.js');
  h.lookups = [from, to];
  h.sender = from;
  return sendInternalDm({ org_id: ORG, from_user_id: from, to_user_id: to, content: 'note' });
}

describe('internal DM relay honours the guest role', () => {
  it('a guest cannot start a DM with an office owner they share no channel with', async () => {
    h.guestIds.add(GUEST);
    await expect(send(GUEST, OWNER)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(h.channelInserts).toBe(0);
    expect(h.messageInserts).toBe(0);
  });

  it('a sender whose membership has no org-scope group row counts as a guest', async () => {
    h.noGroupRow.add(MEMBER);
    await expect(send(MEMBER, OWNER)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(h.channelInserts).toBe(0);
  });

  // Allowed paths.
  it('a guest can leave a note for someone they share a channel with', async () => {
    h.guestIds.add(GUEST);
    h.shared = [OWNER];
    const res = await send(GUEST, OWNER);
    expect(res.message_id).toBe('msg-1');
    expect(h.channelInserts).toBe(1);
  });

  it('a guest can post into a DM that already exists with the recipient', async () => {
    h.guestIds.add(GUEST);
    h.existingDm = true;
    const res = await send(GUEST, OWNER);
    expect(res.channel_id).toBe('dm-1');
    expect(h.channelInserts).toBe(0);
  });

  it('a member can leave a note for anyone in the org', async () => {
    const res = await send(MEMBER, OWNER);
    expect(res.message_id).toBe('msg-1');
    expect(h.channelInserts).toBe(1);
  });
});

describe('internal DM relay and the recipient notification', () => {
  async function sendWith(notify: boolean | undefined) {
    const { sendInternalDm } = await import('../src/services/internal-dm.js');
    const { emitNotification } = await import('../src/lib/notify.js');
    vi.mocked(emitNotification).mockClear();
    h.lookups = [MEMBER, OWNER];
    h.sender = MEMBER;
    await sendInternalDm({
      org_id: ORG,
      from_user_id: MEMBER,
      to_user_id: OWNER,
      content: 'note',
      ...(notify === undefined ? {} : { notify }),
    });
    return vi.mocked(emitNotification);
  }

  it('emits the dm notification by default', async () => {
    const emit = await sendWith(undefined);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0]![0]).toMatchObject({ user_id: OWNER, category: 'dm' });
  });

  it('skips the dm notification when notify is false, but still posts the message', async () => {
    const emit = await sendWith(false);
    expect(emit).not.toHaveBeenCalled();
    expect(h.messageInserts).toBe(1);
  });

  it('emits it when notify is true', async () => {
    const emit = await sendWith(true);
    expect(emit).toHaveBeenCalledTimes(1);
  });
});
