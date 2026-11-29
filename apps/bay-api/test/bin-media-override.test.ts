import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// #495: a Bin scan override covers exactly one version. Bay's anonymous guest media path reads the
// asset row joined to its CURRENT version and honours only that version's own override, never the
// deprecated asset-level column, so an override granted for v1 does not serve an infected v2.

const ORG = '00000000-0000-4000-8000-0000000000aa';
const ASSET = '00000000-0000-4000-8000-0000000000b1';
const V1 = '00000000-0000-4000-8000-0000000000c1';
const V2 = '00000000-0000-4000-8000-0000000000c2';

const dialect = new PgDialect();
const h = vi.hoisted(() => ({ row: null as Record<string, unknown> | null, sql: '' }));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test' } }));
vi.mock('@bigbluebam/storage', () => ({
  requireEnvBootstrapDriver: () => ({ stat: async () => ({ size: 10 }), getStream: async () => ({}) }),
}));
vi.mock('../src/db/index.js', () => ({
  db: {
    execute: async (query: SQL) => {
      h.sql = dialect.sqlToQuery(query).sql;
      return h.row ? [h.row] : [];
    },
  },
}));

import { statBinMedia } from '../src/lib/bin-media.js';

/** The joined row Bay reads: the asset at `current`, judged on that version's own columns. */
function rowFor(current: string, versionScan: string, versionOverride: string | null, assetOverride: string | null) {
  return {
    asset_id: ASSET,
    asset_org_id: ORG,
    current_version_id: current,
    object_key: `k/${current}`,
    content_type: 'video/mp4',
    proxy_object_key: null,
    poster_object_key: null,
    proxy_content_type: null,
    version_id: current,
    version_asset_id: ASSET,
    version_scan_status: versionScan,
    version_scan_override_at: versionOverride,
    // The deprecated asset-level column. Bay must not read it; present here to prove it is ignored.
    scan_override_at: assetOverride,
  };
}

beforeEach(() => {
  h.row = null;
  h.sql = '';
});

describe('Bay guest media honours only the served version\'s own scan override (#495)', () => {
  it('serves an infected v1 that an admin overrode', async () => {
    h.row = rowFor(V1, 'infected', '2026-11-29T10:00:00Z', '2026-11-29T10:00:00Z');
    expect(await statBinMedia(ASSET, ORG, 'original')).toMatchObject({ total: 10 });
    expect(h.sql).toMatch(/LEFT JOIN bin_asset_versions v ON v\.id = a\.current_version_id/);
  });

  it('does not serve v2 (infected or pending) on v1\'s override, even if the asset column still says overridden', async () => {
    h.row = rowFor(V2, 'infected', null, '2026-11-29T10:00:00Z');
    expect(await statBinMedia(ASSET, ORG, 'original')).toBeNull();
    h.row = rowFor(V2, 'pending', null, '2026-11-29T10:00:00Z');
    expect(await statBinMedia(ASSET, ORG, 'original')).toBeNull();
  });

  it('refuses a row whose joined version is not the asset\'s', async () => {
    h.row = { ...rowFor(V2, 'clean', '2026-11-29T10:00:00Z', null), version_asset_id: 'someone-else' };
    expect(await statBinMedia(ASSET, ORG, 'original')).toBeNull();
  });

  it('serves a clean v2 with no override', async () => {
    h.row = rowFor(V2, 'clean', null, null);
    expect(await statBinMedia(ASSET, ORG, 'original')).toMatchObject({ total: 10 });
  });
});
