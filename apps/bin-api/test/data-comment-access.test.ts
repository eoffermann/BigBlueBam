import { describe, it, expect, vi, beforeEach } from 'vitest';

// Commenting on a Bin structured-data item needs exactly what reading the
// item needs: the asset lookup with the caller's org and visibility
// (assetService.getAsset). A caller who cannot read the item (another
// member's private file, a Viewer outside its project) is refused before
// anything is written. A reply must answer a comment on the same item.

const ASSET = '00000000-0000-4000-8000-0000000000e1';
const OTHER_ASSET_COMMENT = '00000000-0000-4000-8000-0000000000e2';
const SAME_ASSET_COMMENT = '00000000-0000-4000-8000-0000000000e3';

const h = vi.hoisted(() => ({
  getAsset: vi.fn(),
  insert: vi.fn(),
  parentRows: [] as unknown[],
}));

vi.mock('../src/db/index.js', () => {
  function chain(rows: () => unknown[]) {
    const obj: any = {};
    obj.then = (ok: Function, bad?: Function) => Promise.resolve(rows()).then(ok as any, bad as any);
    for (const k of ['from', 'where', 'orderBy', 'limit']) obj[k] = vi.fn(() => obj);
    return obj;
  }
  return {
    db: {
      select: vi.fn(() => chain(() => h.parentRows)),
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
  beforeEach(() => {
    vi.clearAllMocks();
    h.parentRows = [];
    h.getAsset.mockResolvedValue({ id: ASSET, current_version_id: null });
    h.insert.mockImplementation(() => {
      const obj: any = {};
      obj.values = vi.fn(() => obj);
      obj.returning = vi.fn(async () => [{ id: 'new-comment', asset_id: ASSET }]);
      return obj;
    });
  });

  it('refuses a caller who cannot read the item, before writing', async () => {
    const svc = await import('../src/services/data.service.js');
    const { NotFoundError } = await import('../src/services/asset.service.js');
    h.getAsset.mockRejectedValueOnce(new NotFoundError('Asset not found'));
    await expect(svc.createComment(ASSET, VIEWER as never, { shape: 'record', body: 'hi' })).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(h.getAsset).toHaveBeenCalledWith(ASSET, VIEWER);
    expect(h.insert).not.toHaveBeenCalled();
  });

  it('refuses a reply to a comment on another item', async () => {
    const svc = await import('../src/services/data.service.js');
    h.parentRows = [];
    await expect(
      svc.createComment(ASSET, VIEWER as never, { shape: 'record', body: 'reply', thread_parent_id: OTHER_ASSET_COMMENT }),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(h.insert).not.toHaveBeenCalled();
  });

  it('accepts a comment and a reply on an item the caller can read', async () => {
    const svc = await import('../src/services/data.service.js');
    await expect(svc.createComment(ASSET, VIEWER as never, { shape: 'record', body: 'hi' })).resolves.toMatchObject({
      id: 'new-comment',
    });
    h.parentRows = [{ id: SAME_ASSET_COMMENT }];
    await expect(
      svc.createComment(ASSET, VIEWER as never, { shape: 'record', body: 'reply', thread_parent_id: SAME_ASSET_COMMENT }),
    ).resolves.toMatchObject({ id: 'new-comment' });
    expect(h.insert).toHaveBeenCalledTimes(2);
  });
});
