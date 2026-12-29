import { beforeEach, describe, expect, it, vi } from 'vitest';
import type Redis from 'ioredis';
import type { Logger } from 'pino';

vi.mock('../src/utils/db.js', () => ({ getDb: vi.fn() }));

import { LAST_SWEEP_KEY, processBanterPresenceSweepJob } from '../src/jobs/banter-presence-sweep.job.js';
import { getDb } from '../src/utils/db.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
const NOW = new Date('2026-12-28T12:00:00Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);

function makeRedis(last: string | null) {
  const store = new Map<string, string>();
  if (last !== null) store.set(LAST_SWEEP_KEY, last);
  return {
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    set: vi.fn(async (k: string, v: string) => {
      store.set(k, v);
      return 'OK';
    }),
    publish: vi.fn(async () => 1),
    store,
  };
}

function sqlText(q: unknown): string {
  // drizzle sql`` objects carry their string chunks in queryChunks.
  const chunks = (q as { queryChunks?: unknown[] }).queryChunks ?? [];
  return chunks
    .map((c) => (typeof c === 'object' && c && 'value' in c ? (c as { value: string[] }).value.join('') : ''))
    .join(' ');
}

describe('banter presence sweep', () => {
  let execute: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    execute = vi.fn();
    (getDb as ReturnType<typeof vi.fn>).mockReturnValue({ execute });
  });

  it('publishes presence.changed to each org room with the effective status', async () => {
    execute.mockResolvedValue([
      {
        user_id: 'u1',
        org_id: 'o1',
        last_seen_at: ago(5.5),
        explicit_status: null,
        custom_status_text: 'Lunch',
        custom_status_emoji: null,
        in_call_channel_id: null,
      },
      {
        user_id: 'u2',
        org_id: 'o2',
        last_seen_at: ago(30.5),
        explicit_status: 'online',
        custom_status_text: null,
        custom_status_emoji: null,
        in_call_channel_id: null,
      },
    ]);
    const redis = makeRedis(String(ago(1).getTime()));
    const { published } = await processBanterPresenceSweepJob(null, redis as unknown as Redis, logger, NOW);

    expect(published).toBe(2);
    const msgs = redis.publish.mock.calls.map((c) => [c[0], JSON.parse(c[1] as string)]);
    expect(msgs[0][0]).toBe('banter:events');
    expect(msgs[0][1].room).toBe('banter:org:o1');
    expect(msgs[0][1].event.type).toBe('presence.changed');
    expect(msgs[0][1].event.data).toMatchObject({ user_id: 'u1', status: 'idle', custom_status_text: 'Lunch' });
    expect(msgs[1][1].room).toBe('banter:org:o2');
    expect(msgs[1][1].event.data).toMatchObject({ user_id: 'u2', status: 'offline' });
    expect(redis.store.get(LAST_SWEEP_KEY)).toBe(String(NOW.getTime()));
  });

  it('skips sticky statuses in SQL and windows from the last sweep (capped at 10 min)', async () => {
    execute.mockResolvedValue([]);
    const redis = makeRedis(String(ago(120).getTime())); // a 2 h gap
    await processBanterPresenceSweepJob(null, redis as unknown as Redis, logger, NOW);

    const q = execute.mock.calls[0][0];
    expect(sqlText(q)).toContain('NOT IN');
    // Bound values, including those nested in sql.join(...) fragments.
    const flat = (chunks: unknown[]): unknown[] =>
      chunks.flatMap((c) =>
        c && typeof c === 'object' && 'queryChunks' in c ? flat((c as { queryChunks: unknown[] }).queryChunks) : [c],
      );
    const params = flat((q as { queryChunks: unknown[] }).queryChunks).filter((c) => typeof c === 'string');
    // Bounds are bound as ISO strings (postgres-js cannot bind a raw Date).
    expect(flat((q as { queryChunks: unknown[] }).queryChunks).some((c) => c instanceof Date)).toBe(false);
    // The window start is capped at now - 10 min, so the earliest bound is
    // now - 10 min - 30 min, never two hours back.
    const dates = (params as string[])
      .filter((p) => /^\d{4}-\d{2}-\d{2}T/.test(p))
      .map((p) => new Date(p).getTime());
    expect(Math.min(...dates)).toBe(ago(40).getTime());
    expect(params).toEqual(expect.arrayContaining(['dnd', 'in_call', 'idle']));
  });
});
