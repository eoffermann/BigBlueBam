/**
 * #495: an admin scan override ("false positive, serve it anyway") covers exactly one version.
 * It used to live on bin_assets and survived new uploads, so whatever was uploaded next (unscanned
 * or infected) was served. Bin's serve gate now honours only the override recorded on the version
 * whose bytes it serves.
 *
 * Unit level: the real asset service over the in-memory row store (helpers/fake-db.ts), which runs
 * no triggers, so the deprecated asset-level mirror is deliberately left set after v2 is uploaded:
 * that proves the gate never reads it. routes.db.test.ts covers the same story end to end (the
 * override route, migration 0383's trigger and the audit row) against a real database.
 */
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type FakeDb = ReturnType<typeof import('./helpers/fake-db.js').createFakeDb>;
type MemStore = ReturnType<typeof import('./helpers/app.js').memoryDriver>;

const h = vi.hoisted(() => ({ fake: null as unknown, mem: null as unknown }));
const fake = () => h.fake as FakeDb;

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
const { binAssets, binAssetVersions } = await import('../src/db/schema/index.js');
const assets = await import('../src/services/asset.service.js');

const ORG = randomUUID();
const USER = randomUUID();
const ADMIN = randomUUID();
const V1_BYTES = Buffer.from('Daily Coconut Count: flagged by the scanner, but it is only coconuts.');
const V2_BYTES = Buffer.from('MALWARE uploaded as a new version of the coconut count');
const AT = '2026-11-29T18:00:00.000Z';

async function drain(s: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of s as AsyncIterable<Buffer>) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString();
}

const served = async (assetId: string) => drain((await assets.streamAssetDownload(assetId, ORG)).stream);

/** What setScanOverride writes: the version's own override, plus the 0383 asset-level mirror. */
function grantOverride(assetId: string, versionId: string) {
  Object.assign(fake().row(binAssetVersions, versionId), {
    scan_override_at: AT,
    scan_overridden_by: ADMIN,
    scan_override_reason: 'The Professor confirmed these are coconuts.',
  });
  Object.assign(fake().row(binAssets, assetId), { scan_override_at: AT, scan_overridden_by: ADMIN });
}

function setScan(assetId: string, status: string) {
  fake().row(binAssets, assetId).scan_status = status;
}

describe('scan override covers one version (#495)', () => {
  let assetId: string;

  beforeEach(() => {
    h.fake = createFakeDb();
    h.mem = memoryDriver();
    assetId = randomUUID();
    fake().seed(binAssets, {
      id: assetId,
      org_id: ORG,
      name: 'Daily Coconut Count',
      content_type: 'text/plain',
      object_key: '',
      size: 0,
      scan_status: 'pending',
      created_by: USER,
    });
  });

  it('override v1, upload v2: v2 is not served while pending or infected, and is once it scans clean', async () => {
    const v1 = (await assets.uploadVersionBytes(assetId, ORG, USER, V1_BYTES)).version.id;
    setScan(assetId, 'infected');
    await expect(served(assetId)).rejects.toBeInstanceOf(assets.ConflictError);

    grantOverride(assetId, v1);
    expect(await served(assetId)).toBe(V1_BYTES.toString());

    const v2 = (await assets.uploadVersionBytes(assetId, ORG, USER, V2_BYTES)).version.id;
    expect(v2).not.toBe(v1);
    // The fake runs no trigger, so the deprecated asset-level column still says "overridden".
    expect(fake().row(binAssets, assetId).scan_override_at).toBe(AT);
    expect(fake().row(binAssetVersions, v2).scan_override_at).toBeNull();

    // Pending: not served, on any path, to a caller with no risk acknowledgement.
    await expect(served(assetId)).rejects.toBeInstanceOf(assets.ConflictError);
    await expect(assets.statServable(assetId, ORG)).rejects.toBeInstanceOf(assets.ConflictError);
    await expect(assets.streamAssetRange(assetId, ORG, 0, 3)).rejects.toBeInstanceOf(assets.ConflictError);

    setScan(assetId, 'infected');
    await expect(served(assetId)).rejects.toBeInstanceOf(assets.ConflictError);
    // Not even an admin with a risk acknowledgement gets it without asking to inspect: the regular
    // (non-admin) acknowledgement path stays closed for infected bytes.
    await expect(
      assets.streamAssetDownload(assetId, ORG, 'original', { acknowledgeRisk: true, allowUnscanned: true }),
    ).rejects.toBeInstanceOf(assets.ConflictError);

    // v1 keeps its own override.
    expect(fake().row(binAssetVersions, v1).scan_override_at).toBe(AT);

    setScan(assetId, 'clean');
    expect(await served(assetId)).toBe(V2_BYTES.toString());
  });

  it('an override recorded on another asset\'s version does not apply', async () => {
    await assets.uploadVersionBytes(assetId, ORG, USER, V1_BYTES);
    setScan(assetId, 'infected');
    const asset = fake().row(binAssets, assetId);
    // A version row with the same id under a different asset never satisfies the gate.
    fake().row(binAssetVersions, String(asset.current_version_id)).asset_id = randomUUID();
    fake().row(binAssetVersions, String(asset.current_version_id)).scan_override_at = AT;
    await expect(served(assetId)).rejects.toBeInstanceOf(assets.ConflictError);
  });
});
