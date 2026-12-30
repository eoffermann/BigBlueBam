// Allowed and refused paths for Bay's Bin references: a member links a Bin
// file of their own org that they can see; another member's private Bin file,
// a project file outside the caller's projects, and a Bin version of a
// different file are refused.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { state, ORG, OWNER, OTHER, BIN_ASSET, BAY_ASSET } = vi.hoisted(() => ({
  state: {
    binRow: null as Record<string, unknown> | null,
    member: false,
    versionOfAsset: true,
    inserts: [] as string[],
    insertedValues: [] as Record<string, unknown>[],
  },
  ORG: '11111111-1111-4111-8111-111111111111',
  OWNER: '22222222-2222-4222-8222-222222222222',
  OTHER: '33333333-3333-4333-8333-333333333333',
  BIN_ASSET: '44444444-4444-4444-8444-444444444444',
  BAY_ASSET: '55555555-5555-4555-8555-555555555555',
}));

vi.mock('../../src/env.js', () => ({
  env: { DATABASE_URL: 'postgres://x:x@localhost:5432/x', PUBLIC_URL: 'http://localhost' },
}));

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

  function text(q: unknown): string {
    const chunks = (q as { queryChunks?: unknown[] }).queryChunks ?? [];
    return chunks
      .map((c) => {
        const v = (c as { value?: unknown }).value;
        return Array.isArray(v) ? v.join('') : typeof c === 'string' ? c : '';
      })
      .join('');
  }

  function chain(resolveRows: () => unknown[]) {
    const c: Record<string, unknown> = {};
    for (const m of ['where', 'limit', 'orderBy', 'leftJoin', 'innerJoin', 'set']) {
      c[m] = () => c;
    }
    c.values = (v: Record<string, unknown>) => {
      state.insertedValues.push(v);
      return c;
    };
    c.returning = () => Promise.resolve(resolveRows());
    c.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
      Promise.resolve(resolveRows()).then(ok, bad);
    return c;
  }

  const bayRow = { id: BAY_ASSET, org_id: ORG, current_version_id: null, bin_asset_id: null };

  const db = {
    select: () => ({
      from: (t: unknown) => chain(() => (tableName(t) === 'bay_assets' ? [bayRow] : [])),
    }),
    insert: (t: unknown) => {
      state.inserts.push(tableName(t));
      return chain(() => [{ id: 'ver-1', asset_id: BAY_ASSET }]);
    },
    update: () => chain(() => [bayRow]),
    execute: async (q: unknown) => {
      const sqlText = text(q);
      if (sqlText.includes('FROM bin_assets')) return state.binRow ? [state.binRow] : [];
      if (sqlText.includes('FROM project_memberships')) return state.member ? [{ ok: 1 }] : [];
      if (sqlText.includes('FROM bin_asset_versions')) return state.versionOfAsset ? [{ id: 'v' }] : [];
      return [];
    },
  };
  return { db, readDb: db };
});

import { createVersion } from '../../src/services/version.service.js';
import { assertBinAssetAccessible } from '../../src/lib/bin-asset-ref.js';

function binAsset(visibility: string, projectId: string | null = null) {
  return {
    id: BIN_ASSET,
    org_id: ORG,
    project_id: projectId,
    created_by: OWNER,
    visibility,
    media_meta: { bounds: [1, 2, 3] },
  };
}

describe('Bay Bin references', () => {
  beforeEach(() => {
    state.binRow = null;
    state.member = false;
    state.versionOfAsset = true;
    state.inserts = [];
    state.insertedValues = [];
  });

  it('links an organization Bin file and copies its probe metadata', async () => {
    state.binRow = binAsset('organization');
    await createVersion(BAY_ASSET, ORG, OTHER, { bin_asset_id: BIN_ASSET }, 'member');
    expect(state.inserts).toContain('bay_asset_versions');
    expect(state.insertedValues[0]?.media_meta).toEqual({ bounds: [1, 2, 3] });
  });

  it('lets the creator link their own private Bin file', async () => {
    state.binRow = binAsset('private');
    await createVersion(BAY_ASSET, ORG, OWNER, { bin_asset_id: BIN_ASSET }, 'member');
    expect(state.inserts).toContain('bay_asset_versions');
  });

  it("refuses another member's private Bin file", async () => {
    state.binRow = binAsset('private');
    await expect(
      createVersion(BAY_ASSET, ORG, OTHER, { bin_asset_id: BIN_ASSET }, 'admin'),
    ).rejects.toThrow(/not found/i);
    expect(state.inserts).toEqual([]);
  });

  it('lets a project member link a project Bin file and refuses a non-member', async () => {
    state.binRow = binAsset('project', '66666666-6666-4666-8666-666666666666');
    state.member = true;
    await expect(
      assertBinAssetAccessible(BIN_ASSET, { id: OTHER, org_id: ORG, role: 'member' }),
    ).resolves.toBeTruthy();
    state.member = false;
    await expect(
      assertBinAssetAccessible(BIN_ASSET, { id: OTHER, org_id: ORG, role: 'member' }),
    ).rejects.toThrow(/not found/i);
  });

  it('refuses a Bin version that belongs to a different Bin file', async () => {
    state.binRow = binAsset('organization');
    state.versionOfAsset = false;
    await expect(
      createVersion(
        BAY_ASSET,
        ORG,
        OTHER,
        { bin_asset_id: BIN_ASSET, bin_version_id: '77777777-7777-4777-8777-777777777777' },
        'member',
      ),
    ).rejects.toThrow(/not found/i);
    expect(state.inserts).toEqual([]);
  });

  it('refuses a Bin version with no Bin file', async () => {
    await expect(
      createVersion(BAY_ASSET, ORG, OTHER, { bin_version_id: '77777777-7777-4777-8777-777777777777' }),
    ).rejects.toThrow(/not found/i);
  });
});
