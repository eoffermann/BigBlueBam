/**
 * #488: a presigned PUT URL stays valid for its whole TTL and S3 accepts any number of PUTs to
 * it. When the URL addressed the version's own key, an uploader could PUT a clean file, wait for
 * the AV sweep to mark it clean, then PUT malware to the same URL and have it served as clean.
 * The URL now addresses a per-upload staging key; completeVersion copies the inspected bytes to a
 * final key no client can write, and the scan and every serve read only that key.
 *
 * Unit level: the real asset service over an in-memory driver and an in-memory row store that
 * evaluates each WHERE like Postgres (helpers/fake-db.ts). routes.db.test.ts covers the same
 * story through the HTTP routes against a real database.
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
  return { ...real, getMediaDriver: () => (h.mem as MemStore).driver };
});

const { createFakeDb } = await import('./helpers/fake-db.js');
const { memoryDriver } = await import('./helpers/app.js');
const { binAssets } = await import('../src/db/schema/index.js');
const assets = await import('../src/services/asset.service.js');

const ORG = randomUUID();
const USER = randomUUID();
const A = Buffer.from('Castaway Rescue Request: signal fire lit at dawn.');
const B = Buffer.from('MALWARE pretending to be a rescue request');

async function drain(s: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of s as AsyncIterable<Buffer>) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString();
}

/** The bytes stored at `key`, or undefined. */
const bytesAt = (key: string) => mem().objects.get(key)?.body;

/** The bin-av-scan sweep's clean verdict: read the row's key, scan those bytes, compare-and-set (#484). */
function scanClean(assetId: string) {
  const row = fake().row(binAssets, assetId);
  const key = String(row.object_key);
  const scanned = bytesAt(key);
  if (row.scan_status === 'pending' && row.object_key === key) row.scan_status = 'clean';
  return { key, scanned };
}

const served = async (assetId: string) => drain((await assets.streamAssetDownload(assetId, ORG)).stream);

describe('presigned upload staging (#488)', () => {
  let assetId: string;

  beforeEach(() => {
    h.fake = createFakeDb();
    h.mem = memoryDriver();
    assetId = randomUUID();
    fake().seed(binAssets, {
      id: assetId,
      org_id: ORG,
      name: 'Castaway Rescue Request',
      content_type: 'text/plain',
      object_key: '',
      size: 0,
      scan_status: 'pending',
      created_by: USER,
    });
  });

  it('the URL addresses a staging key, never the key the version or the asset will hold', async () => {
    const p = await assets.presignVersionUpload(assetId, ORG, USER, { filename: 'rescue.txt' });
    expect(p.expires_in).toBe(120);
    const stagingKey = mem().putToUrl(p.upload_url, A);
    expect(stagingKey).toBe(`${ORG}/bin-staging/${assetId}/${p.version_id}`);
    expect(stagingKey).not.toBe(p.object_key);

    const done = await assets.completeVersion(p.version_id, ORG);
    expect(done.asset.object_key).toBe(p.object_key);
    expect(done.version.object_key).toBe(p.object_key);
    expect(done.asset.scan_status).toBe('pending');
    expect(done.asset.size).toBe(A.length);
    expect(bytesAt(p.object_key)?.equals(A)).toBe(true);
    expect(bytesAt(stagingKey)).toBeUndefined();
  });

  it('presign, PUT A, complete, scan clean, PUT B to the same URL: only A is ever served', async () => {
    const p = await assets.presignVersionUpload(assetId, ORG, USER);
    mem().putToUrl(p.upload_url, A);
    await assets.completeVersion(p.version_id, ORG);
    const verdict = scanClean(assetId);
    expect(verdict.scanned?.equals(A)).toBe(true);

    const reusedKey = mem().putToUrl(p.upload_url, B);
    expect(reusedKey).not.toBe(verdict.key);
    expect(await served(assetId)).toBe(A.toString());
    expect(bytesAt(verdict.key)?.equals(A)).toBe(true);

    // A replayed complete cannot pull B in: a version completes exactly once.
    await expect(assets.completeVersion(p.version_id, ORG)).rejects.toBeInstanceOf(assets.ConflictError);
    expect(await served(assetId)).toBe(A.toString());
    expect(fake().row(binAssets, assetId)).toMatchObject({ scan_status: 'clean', object_key: verdict.key });
  });

  it('the verdict is about the final key: the bytes scanned are the bytes served, whatever the staging key holds', async () => {
    const p = await assets.presignVersionUpload(assetId, ORG, USER);
    mem().putToUrl(p.upload_url, A);
    await assets.completeVersion(p.version_id, ORG);
    // B lands at the staging key BEFORE the sweep runs; the sweep still scans A, and A is served.
    mem().putToUrl(p.upload_url, B);
    const verdict = scanClean(assetId);
    expect(verdict.scanned?.equals(A)).toBe(true);
    expect(await served(assetId)).toBe(String(verdict.scanned));
  });

  it('bytes swapped at the staging key mid-complete are not copied, and a retry leaves the new bytes pending', async () => {
    const p = await assets.presignVersionUpload(assetId, ORG, USER);
    const stagingKey = mem().putToUrl(p.upload_url, A);
    const driver = mem().driver;
    const realStat = driver.stat;
    driver.stat = async (key: string) => {
      const s = await realStat(key);
      if (key === stagingKey) {
        driver.stat = realStat;
        mem().putToUrl(p.upload_url, B);
      }
      return s;
    };
    await expect(assets.completeVersion(p.version_id, ORG)).rejects.toBeInstanceOf(assets.ConflictError);
    driver.stat = realStat;
    expect(bytesAt(p.object_key)).toBeUndefined();
    expect(fake().row(binAssets, assetId).current_version_id).toBeNull();

    const retry = await assets.completeVersion(p.version_id, ORG);
    expect(retry.asset.scan_status).toBe('pending');
    expect(bytesAt(p.object_key)?.equals(B)).toBe(true);
  });

  it('an over-limit presigned upload is refused at complete: 413, nothing copied, staging removed (#505)', async () => {
    const p = await assets.presignVersionUpload(assetId, ORG, USER);
    const big = Buffer.alloc(4097, 0x61);
    const stagingKey = mem().putToUrl(p.upload_url, big);
    const err = await assets.completeVersion(p.version_id, ORG).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(assets.FileTooLargeError);
    expect(err).toMatchObject({ size: 4097, maxBytes: 4096 });
    expect(bytesAt(p.object_key)).toBeUndefined();
    expect(bytesAt(stagingKey)).toBeUndefined();
    // The asset never moved to the oversized bytes, and the version was never claimed.
    expect(fake().row(binAssets, assetId)).toMatchObject({ object_key: '', scan_status: 'pending' });
    expect(fake().row(binAssets, assetId).current_version_id ?? null).toBeNull();

    // A file at the limit completes on the same version.
    mem().putToUrl(p.upload_url, Buffer.alloc(4096, 0x62));
    const done = await assets.completeVersion(p.version_id, ORG);
    expect(done.asset.size).toBe(4096);
  });

  it('a declared size over the limit is refused at presign, before a version is reserved (#505)', async () => {
    await expect(assets.presignVersionUpload(assetId, ORG, USER, { size: 4097 })).rejects.toBeInstanceOf(
      assets.FileTooLargeError,
    );
    const p = await assets.presignVersionUpload(assetId, ORG, USER, { size: 4096 });
    expect(p.upload_url).toBeTruthy();
  });

  it('complete before the PUT is a conflict and leaves the version completable', async () => {
    const p = await assets.presignVersionUpload(assetId, ORG, USER);
    await expect(assets.completeVersion(p.version_id, ORG)).rejects.toBeInstanceOf(assets.ConflictError);
    mem().putToUrl(p.upload_url, A);
    expect((await assets.completeVersion(p.version_id, ORG)).asset.object_key).toBe(p.object_key);
  });
});
