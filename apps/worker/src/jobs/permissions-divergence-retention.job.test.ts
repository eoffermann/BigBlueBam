import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// The job's DELETE runs against an in-memory stand-in for
// permissions_divergence_log. The stand-in honours exactly the statement
// the job builds (cutoff and batch size come from the rendered bind
// parameters), so the test checks which rows the real query removes.

const { table, executed } = vi.hoisted(() => ({
  table: { rows: [] as Array<{ id: string; ts: string }> },
  executed: [] as Array<{ sql: string; params: unknown[] }>,
}));

vi.mock('../utils/db.js', () => {
  const dialect = new PgDialect();
  return {
    getDb: () => ({
      execute: vi.fn(async (q: SQL) => {
        const rendered = dialect.sqlToQuery(q);
        executed.push({ sql: rendered.sql, params: rendered.params });
        const [cutoff, limit] = rendered.params as [string, number];
        if (typeof cutoff !== 'string') throw new Error('cutoff must be bound as an ISO string');
        const victims = table.rows
          .filter((r) => new Date(r.ts).getTime() < new Date(cutoff).getTime())
          .slice(0, limit);
        const ids = new Set(victims.map((v) => v.id));
        table.rows = table.rows.filter((r) => !ids.has(r.id));
        return victims.map((v) => ({ id: v.id }));
      }),
    }),
  };
});

const { processPermissionsDivergenceRetentionJob, DEFAULT_RETENTION_DAYS, BATCH_SIZE } = await import(
  './permissions-divergence-retention.job.js'
);

function fakeLogger(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    level: 'info',
  } as unknown as Logger;
}

function fakeJob(data: Record<string, unknown>): Job {
  return { id: 'retention-job', data } as unknown as Job;
}

const DAY = 24 * 60 * 60 * 1000;
function daysAgo(n: number): string {
  return new Date(Date.now() - n * DAY).toISOString();
}

describe('processPermissionsDivergenceRetentionJob', () => {
  beforeEach(() => {
    table.rows = [];
    executed.length = 0;
    delete process.env.PERMISSIONS_DIVERGENCE_RETENTION_DAYS;
  });

  it('defaults to a 14-day window', () => {
    expect(DEFAULT_RETENTION_DAYS).toBe(14);
  });

  it('deletes rows older than the window and keeps newer rows', async () => {
    table.rows = [
      { id: 'old-30', ts: daysAgo(30) },
      { id: 'old-15', ts: daysAgo(15) },
      { id: 'new-13', ts: daysAgo(13) },
      { id: 'new-1', ts: daysAgo(1) },
      { id: 'new-0', ts: daysAgo(0) },
    ];
    const result = await processPermissionsDivergenceRetentionJob(fakeJob({}) as never, fakeLogger());
    expect(result.deleted).toBe(2);
    expect(result.complete).toBe(true);
    expect(table.rows.map((r) => r.id).sort()).toEqual(['new-0', 'new-1', 'new-13']);
    expect(executed[0]!.sql).toMatch(/DELETE FROM permissions_divergence_log/);
    expect(executed[0]!.sql).toMatch(/WHERE ts < \$1/);
  });

  it('honours a retention override', async () => {
    table.rows = [
      { id: 'a', ts: daysAgo(5) },
      { id: 'b', ts: daysAgo(2) },
    ];
    const result = await processPermissionsDivergenceRetentionJob(
      fakeJob({ retention_days: 3 }) as never,
      fakeLogger(),
    );
    expect(result.deleted).toBe(1);
    expect(table.rows.map((r) => r.id)).toEqual(['b']);
  });

  it('falls back to 14 days when the configured value is invalid', async () => {
    process.env.PERMISSIONS_DIVERGENCE_RETENTION_DAYS = 'nope';
    table.rows = [
      { id: 'old', ts: daysAgo(20) },
      { id: 'new', ts: daysAgo(10) },
    ];
    const result = await processPermissionsDivergenceRetentionJob(fakeJob({}) as never, fakeLogger());
    expect(result.retention_days).toBe(14);
    expect(table.rows.map((r) => r.id)).toEqual(['new']);
  });

  it('deletes a backlog larger than one batch across several batches', async () => {
    const total = BATCH_SIZE * 2 + 7;
    table.rows = Array.from({ length: total }, (_, i) => ({ id: `old-${i}`, ts: daysAgo(40) }));
    table.rows.push({ id: 'keep', ts: daysAgo(1) });
    const result = await processPermissionsDivergenceRetentionJob(fakeJob({}) as never, fakeLogger());
    expect(result.deleted).toBe(total);
    expect(result.batches).toBe(3);
    expect(table.rows.map((r) => r.id)).toEqual(['keep']);
  });
});
