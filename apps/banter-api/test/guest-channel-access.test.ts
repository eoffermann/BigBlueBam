import { describe, it, expect, vi, beforeEach } from 'vitest';

// Banter honours the guest role. Public channels are readable without
// joining for org members, but a guest only gets into the channels they are
// an explicit member of (seeded from the guest invitation), unless the org
// turns on banter_settings.allow_guest_access.

const rowsByTable = new Map<unknown, unknown[]>();

function chain(result: unknown[]) {
  const obj: any = {};
  obj.then = (resolve: Function, reject?: Function) =>
    Promise.resolve(result).then(resolve as any, reject as any);
  for (const k of ['where', 'orderBy', 'innerJoin', 'leftJoin', 'limit']) {
    obj[k] = vi.fn().mockReturnValue(obj);
  }
  return obj;
}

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
vi.mock('../src/db/index.js', () => ({
  db: {
    select: vi.fn(() => ({ from: (t: unknown) => chain(rowsByTable.get(t) ?? []) })),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    execute: vi.fn(async () => []),
  },
  connection: { end: vi.fn() },
}));

const ORG = '00000000-0000-0000-0000-0000000000a1';
const GUEST = '00000000-0000-0000-0000-00000000aaaa';
const MEMBER = '00000000-0000-0000-0000-00000000bbbb';
const CHANNEL = '00000000-0000-0000-0000-000000000c01';

function fakeReply() {
  const r: any = { statusCode: 200, sent: undefined };
  r.status = (code: number) => {
    r.statusCode = code;
    return r;
  };
  r.code = r.status;
  r.send = (body: unknown) => {
    r.sent = body;
    return r;
  };
  return r;
}

async function setup(opts: { allowGuestAccess: boolean; membership: unknown[]; type?: string }) {
  vi.resetModules();
  const schema: any = await import('../src/db/schema/index.js');
  const { clearBanterSettingsCache } = await import('../src/services/settings-cache.js');
  clearBanterSettingsCache();
  rowsByTable.clear();
  rowsByTable.set(schema.banterChannels, [
    { id: CHANNEL, org_id: ORG, type: opts.type ?? 'public', name: 'general', is_archived: false },
  ]);
  rowsByTable.set(schema.banterChannelMemberships, opts.membership);
  rowsByTable.set(schema.banterSettings, [{ org_id: ORG, allow_guest_access: opts.allowGuestAccess }]);
  const { requireChannelMember } = await import('../src/middleware/channel-auth.js');
  return requireChannelMember;
}

function request(userId: string, role: string) {
  return {
    id: 'req-1',
    params: { id: CHANNEL },
    user: { id: userId, org_id: ORG, role, is_superuser: false },
  } as any;
}

describe('Banter public channels honour the guest role', () => {
  beforeEach(() => {
    rowsByTable.clear();
  });

  it('a guest with no channel membership is refused on a public channel', async () => {
    const requireChannelMember = await setup({ allowGuestAccess: false, membership: [] });
    const req = request(GUEST, 'guest');
    const reply = fakeReply();
    await requireChannelMember(req, reply);
    expect(req.channelContext).toBeUndefined();
    expect([403, 404]).toContain(reply.statusCode);
  });

  it('a guest who is a member of the channel gets in', async () => {
    const membership = { channel_id: CHANNEL, user_id: GUEST, role: 'member' };
    const requireChannelMember = await setup({ allowGuestAccess: false, membership: [membership] });
    const req = request(GUEST, 'guest');
    const reply = fakeReply();
    await requireChannelMember(req, reply);
    expect(reply.statusCode).toBe(200);
    expect(req.channelContext?.membership).toEqual(membership);
  });

  it('a guest reads public channels without joining when the org allows guest access', async () => {
    const requireChannelMember = await setup({ allowGuestAccess: true, membership: [] });
    const req = request(GUEST, 'guest');
    const reply = fakeReply();
    await requireChannelMember(req, reply);
    expect(reply.statusCode).toBe(200);
    expect(req.channelContext?.membership.role).toBe('member');
  });

  it('a member still reads a public channel without joining', async () => {
    const requireChannelMember = await setup({ allowGuestAccess: false, membership: [] });
    const req = request(MEMBER, 'member');
    const reply = fakeReply();
    await requireChannelMember(req, reply);
    expect(reply.statusCode).toBe(200);
    expect(req.channelContext?.membership.role).toBe('member');
  });

  it('a guest is still refused on a private channel they are not in, even with guest access on', async () => {
    const requireChannelMember = await setup({ allowGuestAccess: true, membership: [], type: 'private' });
    const req = request(GUEST, 'guest');
    const reply = fakeReply();
    await requireChannelMember(req, reply);
    expect(req.channelContext).toBeUndefined();
    expect(reply.statusCode).toBe(404);
  });
});
