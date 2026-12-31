import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

// Commenting on a Bin structured-data item needs exactly what reading the
// item needs: the asset lookup with the caller's org and visibility
// (assetService.getAsset). A caller who cannot read the item (another
// member's private file, a Viewer outside its project) is refused before
// anything is written. A reply must answer a comment on the same item.

const ASSET = '00000000-0000-4000-8000-0000000000e1';
const OTHER_ASSET_COMMENT = '00000000-0000-4000-8000-0000000000e2';
const SAME_ASSET_COMMENT = '00000000-0000-4000-8000-0000000000e3';
const OTHER_ASSET = '00000000-0000-4000-8000-0000000000e4';
const COMMENTS = [
  { id: SAME_ASSET_COMMENT, asset_id: ASSET },
  { id: OTHER_ASSET_COMMENT, asset_id: OTHER_ASSET },
];

const h = vi.hoisted(() => ({
  getAsset: vi.fn(),
  insert: vi.fn(),
  // The bin_data_comments table the parent lookup reads.
  comments: [] as Record<string, unknown>[],
}));

// The db mock applies the query's WHERE to h.comments: every
// `"column" = $n` comparison, all ANDed (the shape of the parent lookup).
// A lookup that leaves out asset_id therefore finds a comment on another
// item.
vi.mock('../src/db/index.js', async () => {
  const { PgDialect } = await import('drizzle-orm/pg-core');
  const dialect = new PgDialect();
  function applyWhere(rows: Record<string, unknown>[], where: unknown) {
    if (!where) return rows;
    const q = dialect.sqlToQuery(where as never);
    const filters = [...q.sql.matchAll(/"(\w+)" = \$(\d+)/g)].map((m) => ({
      column: m[1]!,
      value: q.params[Number(m[2]) - 1],
    }));
    return rows.filter((r) => filters.every((f) => r[f.column] === f.value));
  }
  function chain() {
    let where: unknown;
    const obj: any = {};
    obj.where = vi.fn((c: unknown) => {
      where = c;
      return obj;
    });
    for (const k of ['from', 'orderBy', 'limit']) obj[k] = vi.fn(() => obj);
    obj.then = (ok: Function, bad?: Function) =>
      Promise.resolve(applyWhere(h.comments, where)).then(ok as any, bad as any);
    return obj;
  }
  return {
    db: {
      select: vi.fn(() => chain()),
      insert: h.insert,
      update: vi.fn(),
      delete: vi.fn(),
      execute: vi.fn(async () => []),
    },
    connection: { end: vi.fn() },
  };
});
vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', UPLOAD_MAX_FILE_SIZE: 26214400 } }));
vi.mock('../src/lib/storage.js', () => ({ readObject: vi.fn(), getMediaDriver: vi.fn() }));
vi.mock('../src/services/asset.service.js', async () => {
  class NotFoundError extends Error {
    statusCode = 404;
    code = 'NOT_FOUND';
  }
  class ConflictError extends Error {
    statusCode = 409;
    code = 'CONFLICT';
  }
  return { getAsset: h.getAsset, NotFoundError, ConflictError };
});

const VIEWER = { id: '00000000-0000-4000-8000-0000000000e9', org_id: 'org', role: 'viewer', is_superuser: false };

describe('Bin data comments need read access to the item', () => {
  // data.service.js pulls in @bigbluebam/structured-data (every codec), so
  // its first import takes seconds on a loaded machine. Load it once here,
  // under the hook's own timeout, so that cost is not billed to whichever
  // test happens to run first.
  let svc: typeof import('../src/services/data.service.js');
  let NotFoundError: typeof import('../src/services/asset.service.js').NotFoundError;
  beforeAll(async () => {
    svc = await import('../src/services/data.service.js');
    ({ NotFoundError } = await import('../src/services/asset.service.js'));
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
    h.comments = COMMENTS;
    h.getAsset.mockResolvedValue({ id: ASSET, current_version_id: null });
    h.insert.mockImplementation(() => {
      const obj: any = {};
      obj.values = vi.fn(() => obj);
      obj.returning = vi.fn(async () => [{ id: 'new-comment', asset_id: ASSET }]);
      return obj;
    });
  });

  it('refuses a caller who cannot read the item, before writing', async () => {
    h.getAsset.mockRejectedValueOnce(new NotFoundError('Asset not found'));
    await expect(svc.createComment(ASSET, VIEWER as never, { shape: 'record', body: 'hi' })).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(h.getAsset).toHaveBeenCalledWith(ASSET, VIEWER);
    expect(h.insert).not.toHaveBeenCalled();
  });

  it('refuses a reply to a comment that exists, but on another item', async () => {
    await expect(
      svc.createComment(ASSET, VIEWER as never, { shape: 'record', body: 'reply', thread_parent_id: OTHER_ASSET_COMMENT }),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(h.insert).not.toHaveBeenCalled();
  });

  it('accepts a comment and a reply on an item the caller can read', async () => {
    await expect(svc.createComment(ASSET, VIEWER as never, { shape: 'record', body: 'hi' })).resolves.toMatchObject({
      id: 'new-comment',
    });
    await expect(
      svc.createComment(ASSET, VIEWER as never, { shape: 'record', body: 'reply', thread_parent_id: SAME_ASSET_COMMENT }),
    ).resolves.toMatchObject({ id: 'new-comment' });
    expect(h.insert).toHaveBeenCalledTimes(2);
  });
});
