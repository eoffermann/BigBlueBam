import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { BIN_SERVE_READABLE_STATUSES } from '@bigbluebam/shared';
import { binServeReadableScanFilter } from '../src/utils/bin-serve-gate.js';

// #497: bin-transcode and bin-model-process filtered on a hand-typed `scan_status IN ('clean',
// 'skipped')`. The filter is now generated from the shared BIN_SERVE_READABLE_STATUSES.

const dialect = new PgDialect();

describe('binServeReadableScanFilter (#497)', () => {
  it('binds one parameter per readable status, from the shared list', () => {
    const q = dialect.sqlToQuery(sql`SELECT id FROM bin_assets WHERE ${binServeReadableScanFilter()}`);
    expect(q.sql).toBe('SELECT id FROM bin_assets WHERE scan_status IN ($1, $2)');
    expect(q.params).toEqual([...BIN_SERVE_READABLE_STATUSES]);
    expect(q.params).toEqual(['clean', 'skipped']);
  });

  it('composes into a larger query with its own parameters', () => {
    const q = dialect.sqlToQuery(sql`SELECT 1 WHERE id = ${'a'} AND ${binServeReadableScanFilter()} LIMIT ${5}`);
    expect(q.sql).toBe('SELECT 1 WHERE id = $1 AND scan_status IN ($2, $3) LIMIT $4');
    expect(q.params).toEqual(['a', 'clean', 'skipped', 5]);
  });
});
