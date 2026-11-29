/**
 * #489: a structured-editor commit marks its own version clean (it is server re-serialization of
 * already-clean text). It used to do that in a second UPDATE guarded only by
 * `scan_status = 'pending'`, the guard #484 removed from the worker. A raw upload completed
 * between the editor's version advance and that UPDATE also leaves the row pending, so the
 * editor's UPDATE marked the uploaded, unscanned bytes clean.
 *
 * The test lands completeVersion immediately after the editor's version-advancing UPDATE, the
 * exact window, using the in-memory row store that evaluates each WHERE like Postgres.
 */
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type FakeDb = ReturnType<typeof import('./helpers/fake-db.js').createFakeDb>;
type MemStore = ReturnType<typeof import('./helpers/app.js').memoryDriver>;

const h = vi.hoisted(() => ({ fake: null as unknown, mem: null as unknown }));
const fake = () => h.fake as FakeDb;
const mem = () => h.mem as MemStore;

vi.mock('../src/env.js', async () => ({ env: (await import('./helpers/app.js')).testEnv() }));
vi.mock('../src/db/index.js', () => ({
  get db() {
    return (h.fake as FakeDb).db;
  },
}));
vi.mock('../src/lib/storage.js', async (orig) => {
  const real = await orig<typeof import('../src/lib/storage.js')>();
  return {
    ...real,
    getMediaDriver: () => (h.mem as MemStore).driver,
    // readObject calls the module-internal getMediaDriver, so it is replaced too.
    readObject: async (key: string) => {
      const o = (h.mem as MemStore).objects.get(key);
      if (!o) throw Object.assign(new Error(`no object ${key}`), { code: 'NoSuchKey' });
      return Buffer.from(o.body);
    },
  };
});

const { createFakeDb } = await import('./helpers/fake-db.js');
const { memoryDriver } = await import('./helpers/app.js');
const { binAssets, binAssetVersions } = await import('../src/db/schema/index.js');
const assets = await import('../src/services/asset.service.js');
const data = await import('../src/services/data.service.js');

const ORG = randomUUID();
const USER = randomUUID();
const CSV = 'day,coconuts\n1,1204\n2,1188\n';
const MALWARE = Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*');

describe('structured-editor commit vs a concurrent raw upload (#489)', () => {
  let assetId: string;

  beforeEach(() => {
    h.fake = createFakeDb();
    h.mem = memoryDriver();
    assetId = randomUUID();
    const v1 = randomUUID();
    const key = `${ORG}/bin/${assetId}/${v1}-coconuts.csv`;
    mem().objects.set(key, { body: Buffer.from(CSV), contentType: 'text/csv' });
    fake().seed(binAssetVersions, {
      id: v1,
      asset_id: assetId,
      version_number: 1,
      object_key: key,
      size: CSV.length,
      integrity: 'seeded',
      content_type: 'text/csv',
      uploaded_by: USER,
    });
    fake().seed(binAssets, {
      id: assetId,
      org_id: ORG,
      name: 'Daily Coconut Count.csv',
      content_type: 'text/csv',
      current_version_id: v1,
      object_key: key,
      size: CSV.length,
      scan_status: 'clean',
      created_by: USER,
    });
  });

  it('an upload completed right after the editor advances the version stays pending', async () => {
    // The attacker's raw upload: presigned and PUT, not yet completed.
    const p = await assets.presignVersionUpload(assetId, ORG, USER, { filename: 'coconuts.csv' });
    mem().putToUrl(p.upload_url, MALWARE);

    // Land the complete right after the editor's UPDATE that advances current_version_id.
    fake().hooks.afterUpdate = async (e) => {
      if (e.table !== 'bin_assets' || e.set.current_version_id === undefined) return;
      fake().hooks.afterUpdate = undefined;
      await assets.completeVersion(p.version_id, ORG);
    };

    const edit = await data.patchRows(assetId, ORG, USER, [{ index: 0, set: { coconuts: '1205' } }]);
    expect(edit.asset.scan_status).toBe('clean');

    const row = fake().row(binAssets, assetId);
    expect(row.current_version_id).toBe(p.version_id);
    expect(row.object_key).toBe(p.object_key);
    expect(row.scan_status).toBe('pending');
  });

  it('without a race, the editor version is clean in the same statement that makes it current', async () => {
    const before = fake().updates.length;
    const edit = await data.patchRows(assetId, ORG, USER, [{ index: 1, set: { coconuts: '1190' } }]);
    const assetWrites = fake()
      .updates.slice(before)
      .filter((u) => u.table === 'bin_assets');
    expect(assetWrites).toHaveLength(1);
    expect(assetWrites[0]?.set).toMatchObject({ current_version_id: edit.version.id, scan_status: 'clean' });
    const row = fake().row(binAssets, assetId);
    expect(row).toMatchObject({ current_version_id: edit.version.id, scan_status: 'clean' });
    expect(mem().objects.get(String(row.object_key))?.body.toString()).toContain('1190');
  });

  it('a raw proxied upload is still pending (the trusted flag is the editor only)', async () => {
    const up = await assets.uploadVersionBytes(assetId, ORG, USER, MALWARE, { filename: 'coconuts.csv' });
    expect(up.asset.scan_status).toBe('pending');
  });
});
