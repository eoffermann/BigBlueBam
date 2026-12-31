import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { PgDialect } from 'drizzle-orm/pg-core';

// Guests only use the channels they are invited to:
//   * they cannot create channels (single or bulk), whatever the org policy;
//   * the "first channel in an empty org" fan-outs add every active member
//     except guests;
//   * a guest who administers a conversation can only add people they share
//     a channel with.

const ORG = '00000000-0000-0000-0000-0000000000a1';
const GUEST = '00000000-0000-0000-0000-00000000aaaa';
const MEMBER = '00000000-0000-0000-0000-00000000bbbb';
const CREATOR = '00000000-0000-0000-0000-00000000cccc';
const STRANGER = '00000000-0000-0000-0000-00000000dddd';
const CHANNEL = '00000000-0000-0000-0000-000000000c01';

const h = vi.hoisted(() => ({
  caller: {} as Record<string, unknown>,
  /** What the org's users table holds (guests included). */
  orgUsers: [] as string[],
  /** What the shared non-guest helper answers. */
  nonGuests: [] as string[],
  /** Whether the guest shares a channel with every target. */
  guestMayAdd: false,
  membershipInserts: [] as Array<{ user_id: string }>,
  channelInserts: 0,
  /** Rows a select on banter_channels answers. */
  channelRows: [] as unknown[],
  /** The where() condition of the last banter_channels select. */
  channelsWhere: undefined as unknown,
  allowGuestAccess: false,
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

vi.mock('../src/db/index.js', async () => {
  const schema: any = await import('../src/db/schema/index.js');
  function chain(result: () => unknown[], returning?: () => unknown[]) {
    const obj: any = {};
    obj.then = (resolve: Function, reject?: Function) =>
      Promise.resolve(result()).then(resolve as any, reject as any);
    for (const k of ['where', 'orderBy', 'innerJoin', 'leftJoin', 'limit', 'set', 'onConflictDoNothing']) {
      obj[k] = vi.fn().mockReturnValue(obj);
    }
    obj.returning = vi.fn(async () => (returning ? returning() : []));
    return obj;
  }
  const channelRow = { id: CHANNEL, org_id: ORG, name: 'first', slug: 'first', type: 'public', member_count: 1 };
  const db: any = {
    select: vi.fn(() => ({
      from: (t: unknown) => {
        if (t === schema.banterSettings) {
          return chain(() => [{ org_id: ORG, allow_guest_access: h.allowGuestAccess }]);
        }
        if (t === schema.banterChannels) {
          const c = chain(() => h.channelRows);
          c.where = vi.fn((cond: unknown) => {
            h.channelsWhere = cond;
            return c;
          });
          return c;
        }
        if (t === schema.users) return chain(() => h.orgUsers.map((id) => ({ id })));
        return chain(() => []);
      },
    })),
    insert: vi.fn((t: unknown) => {
      const c = chain(() => [], () => (t === schema.banterChannels ? [channelRow] : [{ id: 'm' }]));
      c.values = vi.fn((v: any) => {
        if (t === schema.banterChannels) h.channelInserts++;
        if (t === schema.banterChannelMemberships) {
          for (const row of Array.isArray(v) ? v : [v]) h.membershipInserts.push(row);
        }
        return c;
      });
      return c;
    }),
    update: vi.fn(() => chain(() => [])),
    delete: vi.fn(),
    execute: vi.fn(async () => []),
  };
  db.transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(db));
  return { db, connection: { end: vi.fn() } };
});

vi.mock('../src/lib/guest-access.js', async (orig) => {
  const real: any = await orig();
  return {
    ...real,
    listActiveNonGuestOrgMemberIds: vi.fn(async () => h.nonGuests),
    guestMayStartConversationWith: vi.fn(async (user: any) => !real.isGuestCaller(user) || h.guestMayAdd),
  };
});
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => {},
  requireScope: () => async () => {},
}));
vi.mock('../src/middleware/channel-auth.js', () => ({
  requireChannelMember: async () => {},
  requireChannelAdmin: async () => {},
  requireChannelOwner: async () => {},
}));
vi.mock('../src/services/realtime.js', () => ({
  broadcastToOrg: vi.fn(),
  broadcastToChannel: vi.fn(),
  broadcastToUser: vi.fn(),
}));
vi.mock('../src/services/org-permissions-bridge.js', () => ({
  getEffectiveBanterPermissions: vi.fn(async () => ({
    members_can_create_channels: true,
    members_can_create_private_channels: true,
  })),
}));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));
vi.mock('../src/lib/bolt-enrich.js', () => ({ loadEnrichedActor: vi.fn(), loadEnrichedOrg: vi.fn() }));
vi.mock('../src/services/feed-subscriptions.service.js', () => ({ clearChannelSubscriptions: vi.fn() }));

let app: FastifyInstance;

beforeAll(async () => {
  const { default: channelRoutes } = await import('../src/routes/channel.routes.js');
  app = Fastify();
  app.decorate('requireCan', () => async () => {});
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (request) => {
    request.user = h.caller as never;
  });
  await app.register(channelRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  const { clearBanterSettingsCache } = await import('../src/services/settings-cache.js');
  clearBanterSettingsCache();
  h.channelRows = [{ count: 0 }];
  h.channelsWhere = undefined;
  h.allowGuestAccess = false;
  h.orgUsers = [MEMBER, GUEST];
  h.nonGuests = [MEMBER];
  h.guestMayAdd = false;
  h.membershipInserts = [];
  h.channelInserts = 0;
});

const asGuest = () => {
  h.caller = { id: GUEST, org_id: ORG, role: 'guest', is_superuser: false };
};
const asMember = (id = CREATOR) => {
  h.caller = { id, org_id: ORG, role: 'member', is_superuser: false };
};
const addedIds = () => h.membershipInserts.map((r) => r.user_id);

describe('guests cannot create channels', () => {
  it('POST /v1/channels refuses a guest', async () => {
    asGuest();
    const res = await app.inject({ method: 'POST', url: '/v1/channels', payload: { name: 'side-room' } });
    expect(res.statusCode).toBe(403);
    expect(h.channelInserts).toBe(0);
  });

  it('POST /v1/channels/bulk refuses a guest', async () => {
    asGuest();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/channels/bulk',
      payload: { channels: [{ name: 'side-room' }] },
    });
    expect(res.statusCode).toBe(403);
    expect(h.channelInserts).toBe(0);
  });
});

describe('first channel in an empty org leaves guests out', () => {
  it('single create adds members but not guests', async () => {
    asMember();
    const res = await app.inject({ method: 'POST', url: '/v1/channels', payload: { name: 'first' } });
    expect(res.statusCode).toBe(201);
    expect(addedIds()).toContain(CREATOR);
    expect(addedIds()).toContain(MEMBER);
    expect(addedIds()).not.toContain(GUEST);
  });

  it('bulk create adds members but not guests', async () => {
    asMember();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/channels/bulk',
      payload: { channels: [{ name: 'first' }] },
    });
    expect(res.statusCode).toBe(201);
    expect(addedIds()).toContain(MEMBER);
    expect(addedIds()).not.toContain(GUEST);
  });
});

describe('adding people to a conversation', () => {
  it('a guest cannot add someone they share no channel with', async () => {
    asGuest();
    const res = await app.inject({
      method: 'POST',
      url: `/v1/channels/${CHANNEL}/members`,
      payload: { user_ids: [STRANGER] },
    });
    expect(res.statusCode).toBe(403);
    expect(h.membershipInserts).toHaveLength(0);
  });

  it('a guest can add someone they share a channel with', async () => {
    asGuest();
    h.guestMayAdd = true;
    const res = await app.inject({
      method: 'POST',
      url: `/v1/channels/${CHANNEL}/members`,
      payload: { user_ids: [MEMBER] },
    });
    expect(res.statusCode).toBe(200);
    expect(addedIds()).toEqual([MEMBER]);
  });

  it('a member channel admin can add anyone', async () => {
    asMember();
    const res = await app.inject({
      method: 'POST',
      url: `/v1/channels/${CHANNEL}/members`,
      payload: { user_ids: [STRANGER] },
    });
    expect(res.statusCode).toBe(200);
    expect(addedIds()).toEqual([STRANGER]);
  });
});

const publicChannel = { id: CHANNEL, org_id: ORG, name: 'town-square', slug: 'town-square', type: 'public', is_archived: false };

describe('joining a public channel', () => {
  it('a guest cannot join a public channel they were not invited to', async () => {
    asGuest();
    h.channelRows = [publicChannel];
    const res = await app.inject({ method: 'POST', url: `/v1/channels/${CHANNEL}/join` });
    expect(res.statusCode).toBe(403);
    expect(h.membershipInserts).toHaveLength(0);
  });

  it('a guest can join when the org lets guests use every public channel', async () => {
    asGuest();
    h.allowGuestAccess = true;
    h.channelRows = [publicChannel];
    const res = await app.inject({ method: 'POST', url: `/v1/channels/${CHANNEL}/join` });
    expect(res.statusCode).toBe(200);
    expect(addedIds()).toEqual([GUEST]);
  });

  it('a member can join a public channel', async () => {
    asMember();
    h.channelRows = [publicChannel];
    const res = await app.inject({ method: 'POST', url: `/v1/channels/${CHANNEL}/join` });
    expect(res.statusCode).toBe(200);
    expect(addedIds()).toEqual([CREATOR]);
  });
});

describe('browsing public channels', () => {
  const whereSql = () => new PgDialect().sqlToQuery(h.channelsWhere as never).sql;

  it('a guest only browses the public channels they are a member of', async () => {
    asGuest();
    h.channelRows = [publicChannel];
    const res = await app.inject({ method: 'GET', url: '/v1/channels/browse' });
    expect(res.statusCode).toBe(200);
    expect(whereSql()).toContain('"banter_channel_memberships"."user_id"');
  });

  it('a member browses every public channel', async () => {
    asMember();
    h.channelRows = [publicChannel];
    const res = await app.inject({ method: 'GET', url: '/v1/channels/browse' });
    expect(res.statusCode).toBe(200);
    expect(whereSql()).not.toContain('banter_channel_memberships');
  });

  it('a guest browses every public channel when the org allows guest access', async () => {
    asGuest();
    h.allowGuestAccess = true;
    h.channelRows = [publicChannel];
    await app.inject({ method: 'GET', url: '/v1/channels/browse' });
    expect(whereSql()).not.toContain('banter_channel_memberships');
  });
});

describe('listActiveNonGuestOrgMemberIds', () => {
  it('excludes users holding the guest role in the org, and users with no org-scope group row', async () => {
    const { users } = await import('../src/db/schema/index.js');
    const { guestInOrgSql } = await vi.importActual<typeof import('../src/lib/guest-access.js')>(
      '../src/lib/guest-access.js',
    );
    const { sql } = await import('drizzle-orm');
    const q = new PgDialect().sqlToQuery(guestInOrgSql(sql`${users.id}`, ORG));
    expect(q.sql).toContain('account_group_memberships');
    // A guest is anyone without a non-guest group row (membershipOrgRole):
    // the Guest group, or no row at all; a custom group is not a guest.
    expect(q.sql.replace(/\s+/g, ' ')).toMatch(/^NOT EXISTS \(/);
    expect(q.sql).toContain("(pg.legacy_role IS NULL OR pg.legacy_role <> 'guest')");
    expect(q.sql).toContain('"users"."id"');
    expect(q.params).toEqual([ORG]);
  });
});
