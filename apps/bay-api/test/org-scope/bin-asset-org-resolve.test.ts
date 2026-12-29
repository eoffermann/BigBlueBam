import { describe, it, expect, vi } from 'vitest';

// POST /review/resolve (resolveReviewByBinAsset) only links a Bin asset of
// the caller's org: a bin_asset_id owned by another org is rejected and no Bay
// asset or version is created.

const { state, ORG_A, ORG_B, BIN_ASSET_A } = vi.hoisted(() => ({
  state: { bayAssetSelects: 0, inserts: [] as string[] },
  ORG_A: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', // owns the Bin asset
  ORG_B: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', // the caller's org
  BIN_ASSET_A: 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
}));

vi.mock('../../src/env.js', () => ({
  env: { DATABASE_URL: 'postgres://x:x@localhost:5432/x', PUBLIC_URL: 'http://localhost' },
}));

// Table stand-ins (the real schema imports the unbuilt @bigbluebam/db-stubs).
vi.mock('../../src/db/schema/index.js', () => {
  const table = (name: string) =>
    new Proxy({ __table: name } as Record<string, unknown>, {
      get: (t, k) => (k in t ? t[k as string] : { __col: `${name}.${String(k)}` }),
    });
  return {
    bayAssets: table('bay_assets'),
    bayAssetVersions: table('bay_asset_versions'),
    bayReviewLinks: table('bay_review_links'),
  };
});

vi.mock('../../src/db/index.js', async () => {
  const schema = await import('../../src/db/schema/index.js');
  const tableName = (t: unknown) =>
    t === schema.bayAssets ? 'bay_assets' : t === schema.bayAssetVersions ? 'bay_asset_versions' : 'other';

  // Collect every bound value inside a drizzle sql`` object.
  function params(q: unknown, out: unknown[] = []): unknown[] {
    if (q && typeof q === 'object') {
      const chunks = (q as { queryChunks?: unknown[] }).queryChunks;
      if (Array.isArray(chunks)) for (const c of chunks) params(c, out);
      else if ('value' in (q as object) && !Array.isArray((q as { value: unknown }).value)) out.push((q as { value: unknown }).value);
    } else if (typeof q === 'string') {
      out.push(q);
    }
    return out;
  }

  function chain(resolveRows: () => unknown[]) {
    const c: Record<string, unknown> = {};
    for (const m of ['where', 'limit', 'orderBy', 'leftJoin', 'innerJoin', 'set', 'values']) {
      c[m] = () => c;
    }
    c.returning = () => Promise.resolve(resolveRows());
    c.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
      Promise.resolve(resolveRows()).then(ok, bad);
    return c;
  }

  const bayRow = { id: 'bay-1', org_id: ORG_B, current_version_id: 'ver-1', bin_asset_id: BIN_ASSET_A };

  const db = {
    select: () => ({
      from: (t: unknown) =>
        chain(() => {
          const name = tableName(t);
          if (name === 'bay_assets') {
            state.bayAssetSelects += 1;
            // First select is the "existing review" check: none yet.
            return state.bayAssetSelects === 1 ? [] : [bayRow];
          }
          // bay_asset_versions (nextVersionNumber) and any bin-asset lookup
          // through a table object: the Bin asset is not in the caller's org.
          return [];
        }),
    }),
    insert: (t: unknown) => {
      state.inserts.push(tableName(t));
      return chain(() => [tableName(t) === 'bay_assets' ? bayRow : { id: 'ver-1' }]);
    },
    update: () => chain(() => [bayRow]),
    execute: async (q: unknown) => {
      // The Bin asset exists, but in org A. A query scoped to org B finds nothing.
      const p = params(q);
      if (p.includes(ORG_B)) return [];
      return [{ id: BIN_ASSET_A, org_id: ORG_A, media_meta: { from_org: 'A' } }];
    },
  };
  return { db, readDb: db };
});

import { resolveReviewByBinAsset } from '../../src/services/asset.service.js';

describe('Bay review resolve links only Bin assets of the caller org', () => {
  it('rejects a bin_asset_id owned by another org and creates nothing', async () => {
    let threw = false;
    try {
      await resolveReviewByBinAsset(ORG_B, 'user-b', { bin_asset_id: BIN_ASSET_A, content_type: 'video/mp4' });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(state.inserts).toEqual([]);
  });
});
