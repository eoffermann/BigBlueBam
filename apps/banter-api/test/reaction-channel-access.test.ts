import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { PgDialect } from 'drizzle-orm/pg-core';

// Reacting to a Banter message, and listing a message's reactions, needs
// the same access as reading the message's channel (the channel access
// rule in middleware/channel-auth.ts): the channel must be in the caller's
// active org and not archived, and the caller must be a member of it, or it
// must be a public channel they may use without joining. An org admin who
// is not a member of a private channel cannot read it, so cannot react in
// it either. Refusals answer 404 and write nothing.

const ORG = '00000000-0000-4000-8000-0000000000d1';
const OTHER_ORG = '00000000-0000-4000-8000-0000000000d2';
const CALLER = '00000000-0000-4000-8000-0000000000d3';
const CHANNEL = '00000000-0000-4000-8000-0000000000d4';
const MESSAGE = '00000000-0000-4000-8000-0000000000d5';

const state = vi.hoisted(() => ({
  channel: null as null | Record<string, unknown>,
  membership: [] as unknown[],
  role: 'member',
  inserts: 0,
  deletes: 0,
}));

const dialect = new PgDialect();
function params(cond: unknown): unknown[] {
  try {
    return dialect.sqlToQuery(cond as never).params;
  } catch {
    return [];
  }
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

vi.mock('../src/db/index.js', async () => {
  const schema: any = await import('../src/db/schema/index.js');
  function chain(rowsFor: (where: unknown) => unknown[]) {
    let where: unknown;
    const obj: any = {};
    obj.then = (res: Function, rej?: Function) => Promise.resolve(rowsFor(where)).then(res as any, rej as any);
    for (const k of ['orderBy', 'innerJoin', 'leftJoin', 'limit']) obj[k] = vi.fn(() => obj);
    obj.where = vi.fn((c: unknown) => {
      where = c;
      return obj;
    });
    return obj;
  }
  function rowsFor(table: unknown, where: unknown): unknown[] {
    if (table === schema.banterMessages) {
      return [{ id: MESSAGE, channel_id: CHANNEL, author_id: CALLER, is_deleted: false, thread_parent_id: null }];
    }
    if (table === schema.banterChannels) {
      const ch = state.channel;
      if (!ch) return [];
      // Emulate the real filter: a lookup scoped to an org finds the channel
      // only in its own org.
      const p = params(where);
      const scopedToOrg = p.includes(ORG) || p.includes(OTHER_ORG);
      if (scopedToOrg && !p.includes(ch.org_id)) return [];
      return [ch];
    }
    if (table === schema.banterChannelMemberships) return state.membership;
    return [];
  }
  const write = (kind: 'inserts' | 'deletes') =>
    vi.fn(() => {
      state[kind]++;
      const obj: any = {};
      for (const k of ['values', 'where', 'set', 'returning']) obj[k] = vi.fn(() => obj);
      obj.then = (res: Function) => Promise.resolve([]).then(res as any);
      return obj;
    });
  return {
    db: {
      select: vi.fn(() => ({ from: (t: unknown) => chain((w) => rowsFor(t, w)) })),
      insert: write('inserts'),
      delete: write('deletes'),
      update: vi.fn(() => {
        const obj: any = {};
        for (const k of ['set', 'where']) obj[k] = vi.fn(() => obj);
        obj.then = (res: Function) => Promise.resolve([]).then(res as any);
        return obj;
      }),
      execute: vi.fn(async () => []),
    },
    connection: { end: vi.fn() },
  };
});

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/lib/guest-access.js', () => ({
  canUsePublicChannelsWithoutMembership: vi.fn(async (user: { role: string }) => user.role !== 'guest'),
}));
vi.mock('../src/services/realtime.js', () => ({ broadcastToChannel: vi.fn() }));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn(async () => undefined) }));
vi.mock('../src/lib/bolt-enrich.js', () => ({
  loadEnrichedChannel: vi.fn(async () => ({ id: CHANNEL })),
  loadEnrichedActor: vi.fn(async () => ({ id: CALLER })),
  loadEnrichedOrg: vi.fn(async () => ({ id: ORG })),
  buildMessageUrl: vi.fn(() => ''),
}));

import reactionRoutes from '../src/routes/reaction.routes.js';

function channel(overrides: Record<string, unknown> = {}) {
  return { id: CHANNEL, org_id: ORG, type: 'private', name: 'leadership', is_archived: false, ...overrides };
}
const MEMBERSHIP = [{ channel_id: CHANNEL, user_id: CALLER, role: 'member' }];

describe('Banter reactions follow the channel access rule', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: CALLER,
        org_id: ORG,
        active_org_id: ORG,
        role: state.role,
        is_superuser: false,
        display_name: 'Caller',
      };
    });
    await app.register(reactionRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    state.channel = channel();
    state.membership = [];
    state.role = 'member';
    state.inserts = 0;
    state.deletes = 0;
  });

  const react = () =>
    app.inject({ method: 'POST', url: `/v1/messages/${MESSAGE}/reactions`, payload: { emoji: 'tada' } });
  const list = () => app.inject({ method: 'GET', url: `/v1/messages/${MESSAGE}/reactions` });

  it('refuses an org admin who is not a member of a private channel', async () => {
    state.role = 'admin';
    expect((await react()).statusCode).toBe(404);
    expect((await list()).statusCode).toBe(404);
    expect(state.inserts).toBe(0);
  });

  it('refuses a member of an archived channel', async () => {
    state.channel = channel({ is_archived: true });
    state.membership = MEMBERSHIP;
    expect((await react()).statusCode).toBe(404);
    expect(state.inserts).toBe(0);
  });

  it('refuses a channel outside the caller active org, even with a membership row', async () => {
    state.channel = channel({ org_id: OTHER_ORG });
    state.membership = MEMBERSHIP;
    expect((await react()).statusCode).toBe(404);
    expect((await list()).statusCode).toBe(404);
    expect(state.inserts).toBe(0);
  });

  it('refuses a viewer who is not a member of a private channel', async () => {
    state.role = 'viewer';
    expect((await react()).statusCode).toBe(404);
    expect(state.inserts).toBe(0);
  });

  it('refuses a guest on a public channel they were not added to', async () => {
    state.role = 'guest';
    state.channel = channel({ type: 'public' });
    expect((await react()).statusCode).toBe(404);
    expect(state.inserts).toBe(0);
  });

  it('allows a channel member', async () => {
    state.membership = MEMBERSHIP;
    const res = await react();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { action: 'added', emoji: 'tada' } });
    expect(state.inserts).toBe(1);
    expect((await list()).statusCode).toBe(200);
  });

  it('allows an org member on a public channel they can read without joining', async () => {
    state.channel = channel({ type: 'public' });
    expect((await react()).statusCode).toBe(200);
    expect(state.inserts).toBe(1);
  });
});
