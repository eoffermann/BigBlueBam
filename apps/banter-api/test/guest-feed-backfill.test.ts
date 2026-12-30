import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// The Feed honours the guest role: a guest who may not use unjoined public
// channels keeps only entries from channels they are a member of, and the
// backfill never seeds unjoined public channels for them. The cleanup sweep
// runs at most once per throttle window, not on every Feed read.

const ORG = '00000000-0000-0000-0000-0000000000a1';
const USER = '00000000-0000-0000-0000-00000000aaaa';

const h = vi.hoisted(() => ({ executed: [] as string[] }));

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

vi.mock('../src/db/index.js', () => {
  const dialect = new PgDialect();
  function chain(result: unknown[]) {
    const obj: any = {};
    obj.then = (resolve: Function, reject?: Function) =>
      Promise.resolve(result).then(resolve as any, reject as any);
    for (const k of ['where', 'orderBy', 'innerJoin', 'leftJoin', 'limit']) {
      obj[k] = vi.fn().mockReturnValue(obj);
    }
    return obj;
  }
  return {
    db: {
      // The feed is already populated (so only the throttled top-up runs).
      select: vi.fn(() => ({ from: () => chain([{ one: 1 }]) })),
      execute: vi.fn(async (q: unknown) => {
        h.executed.push(dialect.sqlToQuery(q as never).sql);
        return [];
      }),
    },
    connection: { end: vi.fn() },
  };
});

function fakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
      if (args.includes('NX') && store.has(k)) return null;
      store.set(k, v);
      return 'OK';
    }),
  };
}

const deletes = () => h.executed.filter((s) => s.includes('DELETE FROM banter_feed_entries'));
const inserts = () => h.executed.filter((s) => s.includes('INSERT INTO banter_feed_entries'));

beforeEach(() => {
  h.executed = [];
});

describe('Feed backfill honours the guest role', () => {
  it('sweeps unjoined-channel entries for a guest once per throttle window', async () => {
    const { ensureVisibleBackfill } = await import('../src/services/feed-read.service.js');
    const redis = fakeRedis();
    await ensureVisibleBackfill(redis as never, USER, ORG, 14, false);
    expect(deletes()).toHaveLength(1);
    await ensureVisibleBackfill(redis as never, USER, ORG, 14, false);
    await ensureVisibleBackfill(redis as never, USER, ORG, 14, false);
    expect(deletes()).toHaveLength(1);
  });

  it('never seeds unjoined public channels for a guest', async () => {
    const { ensureVisibleBackfill } = await import('../src/services/feed-read.service.js');
    await ensureVisibleBackfill(fakeRedis() as never, USER, ORG, 14, false);
    expect(inserts()).toHaveLength(1);
    expect(inserts()[0]).not.toContain("bc.type = 'public' AND bc.org_id");
  });

  it('still sweeps on every read when Redis is unavailable', async () => {
    const { ensureVisibleBackfill } = await import('../src/services/feed-read.service.js');
    await ensureVisibleBackfill(undefined, USER, ORG, 14, false);
    await ensureVisibleBackfill(undefined, USER, ORG, 14, false);
    expect(deletes()).toHaveLength(2);
  });

  // Allowed path.
  it('a member gets public channels seeded and no sweep', async () => {
    const { ensureVisibleBackfill } = await import('../src/services/feed-read.service.js');
    await ensureVisibleBackfill(fakeRedis() as never, USER, ORG, 14, true);
    expect(deletes()).toHaveLength(0);
    expect(inserts()[0]).toContain("bc.type = 'public' AND bc.org_id");
  });
});
