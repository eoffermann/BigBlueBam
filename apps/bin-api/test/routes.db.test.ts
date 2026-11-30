/**
 * #178: bin-api route coverage against a real migrated database: authentication, the API-key
 * scope gate, org scoping on every read and write, and the storage paths (proxied upload into
 * an org-namespaced object key, the AV-scan serving gate, byte ranges, and delete removing the
 * bytes). Storage is an in-memory driver; everything else is the real service and SQL.
 *
 * Runs whenever DATABASE_URL points at a migrated database; skips otherwise.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { BIN_SERVE_READ_POLICY, isBinVersionReadable, type BinVersionScanRow } from '@bigbluebam/shared';
import { createWorld, destroyWorld, type World } from './helpers/world.js';

const DATABASE_URL = process.env.DATABASE_URL;

const mem = vi.hoisted(() => ({ store: null as null | ReturnType<typeof import('./helpers/app.js').memoryDriver> }));

/** The in-memory driver the storage mock below installs. */
function memStore() {
  if (!mem.store) throw new Error('the memory driver is installed by the storage mock');
  return mem.store;
}

vi.mock('../src/env.js', async () => ({ env: (await import('./helpers/app.js')).testEnv() }));
vi.mock('../src/lib/storage.js', async (orig) => {
  const real = await orig<typeof import('../src/lib/storage.js')>();
  const { memoryDriver } = await import('./helpers/app.js');
  mem.store = memoryDriver();
  return { ...real, getMediaDriver: () => memStore().driver };
});

describe.skipIf(!DATABASE_URL)('bin-api routes (#178, real DB)', () => {
  let sql: postgres.Sql;
  let w: World;
  let app: FastifyInstance;
  let multipartFile: typeof import('./helpers/app.js').multipartFile;

  const as = (session: string) => ({ cookie: `session=${session}` });
  const key = (k: string) => ({ authorization: `Bearer ${k}` });
  const BYTES = Buffer.from('Daily Coconut Count: 1,204 coconuts, 3 suspicious.');

  beforeAll(async () => {
    sql = postgres(DATABASE_URL as string, { max: 2, onnotice: () => {} });
    w = await createWorld(sql);
    const helpers = await import('./helpers/app.js');
    multipartFile = helpers.multipartFile;
    app = await helpers.buildBinApp();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (w) await destroyWorld(sql, w);
    await sql?.end({ timeout: 5 });
    const { connection } = await import('../src/db/index.js');
    await connection.end({ timeout: 5 });
  });

  async function newAsset(session: string, name: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/assets',
      headers: as(session),
      payload: { name, content_type: 'text/plain', tags: ['island'] },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().data.id as string;
  }

  async function upload(session: string, assetId: string, body = BYTES) {
    const mp = multipartFile('coconuts.txt', 'text/plain', body);
    return app.inject({
      method: 'POST',
      url: `/v1/assets/${assetId}/upload`,
      headers: { ...as(session), ...mp.headers },
      payload: mp.payload,
    });
  }

  const raw = (session: string, assetId: string, extra: Record<string, string> = {}, qs = '') =>
    app.inject({ method: 'GET', url: `/v1/assets/${assetId}/raw${qs}`, headers: { ...as(session), ...extra } });

  describe('authentication', () => {
    it('every route is 401 without a session or key', async () => {
      for (const [method, url] of [
        ['GET', '/v1/assets'],
        ['POST', '/v1/assets'],
        ['GET', `/v1/assets/${randomUUID()}/raw`],
        ['POST', `/v1/assets/${randomUUID()}/upload`],
        ['GET', '/v1/folders'],
        ['GET', '/v1/scan/overview'],
      ] as const) {
        const res = await app.inject({ method, url, payload: method === 'GET' ? undefined : {} });
        expect(res.statusCode, `${method} ${url}`).toBe(401);
      }
    });

    it("a Bam API key authenticates, and a 'read' key may read but not write", async () => {
      expect((await app.inject({ method: 'GET', url: '/v1/assets', headers: key(w.readKey) })).statusCode).toBe(200);
      const write = await app.inject({
        method: 'POST',
        url: '/v1/assets',
        headers: key(w.readKey),
        payload: { name: 'Radio schematic', content_type: 'image/png' },
      });
      expect(write.statusCode).toBe(403);
    });
  });

  describe('storage paths', () => {
    it('a proxied upload lands under an org-namespaced key and becomes the current version', async () => {
      const id = await newAsset(w.sessions.skipper, 'Daily Coconut Count');
      const res = await upload(w.sessions.skipper, id);
      expect(res.statusCode, res.body).toBe(201);
      const { version, asset } = res.json().data;
      expect(version.version_number).toBe(1);
      expect(asset.current_version_id).toBe(version.id);
      expect(asset.size).toBe(BYTES.length);
      expect(asset.scan_status).toBe('pending');
      expect(version.object_key).toContain(w.orgA);
      expect(memStore().objects.get(version.object_key)?.body.equals(BYTES)).toBe(true);
    });

    it('a storage blip on a HEAD after the write does not fail a landed upload (#480)', async () => {
      const id = await newAsset(w.sessions.skipper, 'Howell Luau RSVP');
      const store = mem.store;
      if (!store) throw new Error('the memory driver is installed in beforeAll');
      const driver = store.driver as { stat: (key: string) => Promise<unknown> };
      const realStat = driver.stat;
      driver.stat = () => Promise.reject(Object.assign(new Error('slow down'), { code: 'SlowDown' }));
      try {
        const res = await upload(w.sessions.skipper, id);
        expect(res.statusCode, res.body).toBe(201);
        const { version, asset } = res.json().data;
        expect(asset.size).toBe(BYTES.length);
        const rows = await sql`SELECT integrity FROM bin_assets WHERE id = ${id}`;
        expect(String(rows[0]?.integrity)).toMatch(/^sha256-/);
        expect(store.objects.get(version.object_key)?.body.equals(BYTES)).toBe(true);
      } finally {
        driver.stat = realStat;
      }
    });

    it('the AV-scan gate: pending bytes are refused, an admin may inspect with acknowledge_risk, clean bytes serve', async () => {
      const id = await newAsset(w.sessions.skipper, 'Rescue Sighting Report');
      expect((await upload(w.sessions.skipper, id)).statusCode).toBe(201);

      expect((await raw(w.sessions.gilligan, id)).statusCode).toBe(409);
      expect((await raw(w.sessions.gilligan, id, {}, '?acknowledge_risk=true')).statusCode).toBe(409);
      const admin = await raw(w.sessions.skipper, id, {}, '?acknowledge_risk=true');
      expect(admin.statusCode, admin.body).toBe(200);
      expect(admin.body).toBe(BYTES.toString());

      await sql`UPDATE bin_assets SET scan_status = 'clean' WHERE id = ${id}`;
      const clean = await raw(w.sessions.gilligan, id);
      expect(clean.statusCode).toBe(200);
      expect(clean.headers['content-type']).toMatch(/text\/plain/);

      const ranged = await raw(w.sessions.gilligan, id, { range: 'bytes=6-13' });
      expect(ranged.statusCode).toBe(206);
      expect(ranged.body).toBe('Coconut ');
      expect(ranged.headers['content-range']).toBe(`bytes 6-13/${BYTES.length}`);
    });

    it('an infected file is refused even to an admin unless overridden; only an admin may override', async () => {
      const id = await newAsset(w.sessions.skipper, 'Suspicious coconut.exe');
      expect((await upload(w.sessions.skipper, id)).statusCode).toBe(201);
      await sql`UPDATE bin_assets SET scan_status = 'infected' WHERE id = ${id}`;
      expect((await raw(w.sessions.skipper, id)).statusCode).toBe(409);

      const override = (session: string) =>
        app.inject({
          method: 'POST',
          url: `/v1/assets/${id}/scan-override`,
          headers: as(session),
          payload: { allow: true, reason: 'Professor confirmed it is a coconut.' },
        });
      expect((await override(w.sessions.gilligan)).statusCode).toBe(403);
      const ok = await override(w.sessions.skipper);
      expect(ok.statusCode, ok.body).toBe(200);
      expect((await raw(w.sessions.gilligan, id)).statusCode).toBe(200);
    });

    it('an override covers one version: v2 uploaded after it is not served; v1 keeps it; every call is audited (#495)', async () => {
      const id = await newAsset(w.sessions.skipper, 'Daily Coconut Count (flagged)');
      const up1 = await upload(w.sessions.skipper, id);
      expect(up1.statusCode, up1.body).toBe(201);
      const v1: string = up1.json().data.version.id;
      await sql`UPDATE bin_assets SET scan_status = 'infected' WHERE id = ${id}`;

      const override = (payload: Record<string, unknown>) =>
        app.inject({ method: 'POST', url: `/v1/assets/${id}/scan-override`, headers: as(w.sessions.skipper), payload });
      const granted = await override({ allow: true, reason: 'Only coconuts.', version_id: v1 });
      expect(granted.statusCode, granted.body).toBe(200);
      expect(granted.json().data).toMatchObject({ id, version_id: v1, scan_overridden_by: w.skipper });
      expect((await raw(w.sessions.gilligan, id)).statusCode).toBe(200);

      const [v1Row] = await sql`SELECT scan_override_at, scan_overridden_by, scan_status FROM bin_asset_versions WHERE id = ${v1}`;
      expect(v1Row?.scan_override_at).not.toBeNull();
      expect(v1Row?.scan_status).toBe('infected');

      // v2 arrives: pending, then infected. Neither is served on v1's override.
      const up2 = await upload(w.sessions.skipper, id, Buffer.from('not a coconut'));
      expect(up2.statusCode, up2.body).toBe(201);
      const v2: string = up2.json().data.version.id;
      expect(up2.json().data.asset.scan_override_at).toBeNull(); // 0383 mirror reset on the version move
      expect((await raw(w.sessions.gilligan, id)).statusCode).toBe(409);
      await sql`UPDATE bin_assets SET scan_status = 'infected' WHERE id = ${id}`;
      expect((await raw(w.sessions.gilligan, id)).statusCode).toBe(409);

      // v1 still carries its own override when read by version (the shared check every reader uses).
      const byVersion = async (versionId: string) => {
        const [row] = await sql<BinVersionScanRow[]>`
          SELECT a.id AS asset_id, a.org_id AS asset_org_id, v.id AS version_id, v.asset_id AS version_asset_id,
                 v.scan_status AS version_scan_status, v.scan_override_at AS version_scan_override_at
            FROM bin_assets a LEFT JOIN bin_asset_versions v ON v.id = ${versionId}
           WHERE a.id = ${id}`;
        return isBinVersionReadable(row, { orgId: w.orgA, assetId: id, versionId }, BIN_SERVE_READ_POLICY);
      };
      expect(await byVersion(v1)).toBe(true);
      expect(await byVersion(v2)).toBe(false);

      // An override aimed at the version the admin reviewed (v1) is refused now that v2 is current.
      expect((await override({ allow: true, reason: 'stale view', version_id: v1 })).statusCode).toBe(409);
      const [v2Row] = await sql`SELECT scan_override_at FROM bin_asset_versions WHERE id = ${v2}`;
      expect(v2Row?.scan_override_at).toBeNull();

      // Revoke on the current version, then the audit trail: grant on v1, revoke on v2, by the admin.
      expect((await override({ allow: false })).statusCode).toBe(200);
      const audit = await sql`
        SELECT version_id, action, actor_id, reason, scan_status FROM bin_scan_override_audit
         WHERE asset_id = ${id} ORDER BY created_at, action`;
      expect(audit.map((a) => [a.version_id, a.action, a.actor_id, a.scan_status])).toEqual([
        [v1, 'grant', w.skipper, 'infected'],
        [v2, 'revoke', w.skipper, 'infected'],
      ]);
    });

    it('delete removes the row and the bytes', async () => {
      const id = await newAsset(w.sessions.skipper, 'Old raft plan');
      const up = await upload(w.sessions.skipper, id);
      const objectKey: string = up.json().data.version.object_key;
      const del = await app.inject({ method: 'DELETE', url: `/v1/assets/${id}`, headers: as(w.sessions.skipper) });
      expect(del.statusCode, del.body).toBe(200);
      expect(memStore().objects.has(objectKey)).toBe(false);
      expect(await sql`SELECT id FROM bin_assets WHERE id = ${id}`).toHaveLength(0);
    });

    it('tags and folders round-trip', async () => {
      const folder = await app.inject({
        method: 'POST',
        url: '/v1/folders',
        headers: as(w.sessions.skipper),
        payload: { name: 'Lagoon photos' },
      });
      expect(folder.statusCode, folder.body).toBe(201);
      const id = await newAsset(w.sessions.skipper, 'Lagoon at dawn');
      const moved = await app.inject({
        method: 'PATCH',
        url: `/v1/assets/${id}`,
        headers: as(w.sessions.skipper),
        payload: { folder_id: folder.json().data.id, tags: ['lagoon'] },
      });
      expect(moved.statusCode, moved.body).toBe(200);
      const inFolder = await app.inject({
        method: 'GET',
        url: `/v1/assets?folder_id=${folder.json().data.id}`,
        headers: as(w.sessions.skipper),
      });
      expect(inFolder.json().data.map((a: { id: string }) => a.id)).toEqual([id]);
      const tags = await app.inject({ method: 'GET', url: '/v1/tags', headers: as(w.sessions.skipper) });
      expect(tags.json().data).toEqual(expect.arrayContaining(['island', 'lagoon']));
    });
  });

  describe('presigned upload: a reused PUT URL never changes scanned or served bytes (#488)', () => {
    const A = Buffer.from('Castaway Rescue Request: signal fire lit at dawn.');
    const B = Buffer.from('MALWARE pretending to be a rescue request');

    async function presign(session: string, assetId: string) {
      const res = await app.inject({
        method: 'POST',
        url: `/v1/assets/${assetId}/versions`,
        headers: as(session),
        payload: { filename: 'rescue.txt', content_type: 'text/plain' },
      });
      expect(res.statusCode, res.body).toBe(201);
      return res.json().data as { version_id: string; object_key: string; upload_url: string; expires_in: number };
    }
    const complete = (session: string, versionId: string) =>
      app.inject({ method: 'POST', url: `/v1/versions/${versionId}/complete`, headers: as(session) });
    /** What the bin-av-scan sweep writes for a clean verdict: a compare-and-set on the key and version it read (#484). */
    async function scanClean(assetId: string) {
      const [row] = await sql`SELECT object_key, current_version_id FROM bin_assets WHERE id = ${assetId}`;
      if (!row) throw new Error(`no asset ${assetId}`);
      const key = String(row.object_key);
      const scanned = memStore().objects.get(key)?.body ?? Buffer.alloc(0);
      await sql`UPDATE bin_assets SET scan_status = 'clean'
                 WHERE id = ${assetId} AND scan_status = 'pending'
                   AND object_key = ${key} AND current_version_id = ${row.current_version_id}`;
      return { key, scanned };
    }

    it('the URL writes a staging key; complete moves the bytes to a final key no URL addresses', async () => {
      const id = await newAsset(w.sessions.skipper, 'Castaway Rescue Request');
      const p = await presign(w.sessions.skipper, id);
      expect(p.expires_in).toBe(120);
      const stagingKey = memStore().putToUrl(p.upload_url, A, 'text/plain');
      expect(stagingKey).not.toBe(p.object_key);
      expect(stagingKey).toContain(`${w.orgA}/bin-staging/`);
      expect(memStore().objects.has(p.object_key)).toBe(false);

      const res = await complete(w.sessions.skipper, p.version_id);
      expect(res.statusCode, res.body).toBe(200);
      const { version, asset } = res.json().data;
      expect(asset.object_key).toBe(p.object_key);
      expect(version.object_key).toBe(p.object_key);
      expect(asset.scan_status).toBe('pending');
      expect(asset.size).toBe(A.length);
      expect(memStore().objects.get(p.object_key)?.body.equals(A)).toBe(true);
      expect(memStore().objects.has(stagingKey)).toBe(false);
    });

    it('presign, PUT A, complete, scan clean, PUT B to the same URL: B is never served and never inherits the verdict', async () => {
      const id = await newAsset(w.sessions.skipper, 'Howell Luau RSVP');
      const p = await presign(w.sessions.skipper, id);
      memStore().putToUrl(p.upload_url, A, 'text/plain');
      expect((await complete(w.sessions.skipper, p.version_id)).statusCode).toBe(200);
      const verdict = await scanClean(id);
      expect(verdict.scanned.equals(A)).toBe(true);

      // The attack: reuse the still-valid upload URL.
      const reusedKey = memStore().putToUrl(p.upload_url, B, 'text/plain');
      expect(reusedKey).not.toBe(verdict.key);

      // Every serve path still returns A, the bytes the verdict was for.
      const full = await raw(w.sessions.gilligan, id);
      expect(full.statusCode, full.body).toBe(200);
      expect(full.body).toBe(A.toString());
      const ranged = await raw(w.sessions.gilligan, id, { range: `bytes=0-${A.length - 1}` });
      expect(ranged.body).toBe(A.toString());
      expect(memStore().objects.get(verdict.key)?.body.equals(A)).toBe(true);

      // Replaying complete cannot pull B in either: a version completes exactly once.
      const replay = await complete(w.sessions.skipper, p.version_id);
      expect(replay.statusCode, replay.body).toBe(409);
      expect((await raw(w.sessions.gilligan, id)).body).toBe(A.toString());
      const [row] = await sql`SELECT scan_status, object_key FROM bin_assets WHERE id = ${id}`;
      expect(row).toMatchObject({ scan_status: 'clean', object_key: verdict.key });
    });

    it('bytes swapped at the staging key during complete are not copied; a retry copies, and scans, the new bytes', async () => {
      const id = await newAsset(w.sessions.skipper, 'Daily Coconut Count');
      const p = await presign(w.sessions.skipper, id);
      const stagingKey = memStore().putToUrl(p.upload_url, A, 'text/plain');
      const driver = memStore().driver as { stat: (key: string) => Promise<unknown> };
      const realStat = driver.stat;
      // The client PUTs B right after complete's HEAD of the staging object.
      driver.stat = async (key: string) => {
        const s = await realStat(key);
        if (key === stagingKey) {
          driver.stat = realStat;
          memStore().putToUrl(p.upload_url, B, 'text/plain');
        }
        return s;
      };
      try {
        const res = await complete(w.sessions.skipper, p.version_id);
        expect(res.statusCode, res.body).toBe(409);
      } finally {
        driver.stat = realStat;
      }
      expect(memStore().objects.has(p.object_key)).toBe(false);
      const [before] = await sql`SELECT current_version_id FROM bin_assets WHERE id = ${id}`;
      expect(before?.current_version_id).toBeNull();

      // The claim was released, so the client may complete again; what lands is pending, not clean.
      const retry = await complete(w.sessions.skipper, p.version_id);
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json().data.asset.scan_status).toBe('pending');
      expect(memStore().objects.get(p.object_key)?.body.equals(B)).toBe(true);
      expect((await scanClean(id)).scanned.equals(B)).toBe(true);
    });

    it('an over-limit presigned upload is a 413 FILE_TOO_LARGE at complete with nothing at the final key (#505)', async () => {
      const id = await newAsset(w.sessions.skipper, 'Castaway raft blueprint scan');
      const p = await presign(w.sessions.skipper, id);
      const stagingKey = memStore().putToUrl(p.upload_url, Buffer.alloc(4097, 0x61), 'application/octet-stream');
      const res = await complete(w.sessions.skipper, p.version_id);
      expect(res.statusCode, res.body).toBe(413);
      expect(res.json().error.code).toBe('FILE_TOO_LARGE');
      expect(memStore().objects.has(p.object_key)).toBe(false);
      expect(memStore().objects.has(stagingKey)).toBe(false);
      const [row] = await sql`SELECT current_version_id FROM bin_assets WHERE id = ${id}`;
      expect(row?.current_version_id).toBeNull();

      // A declared size over the limit is refused at presign.
      const refused = await app.inject({
        method: 'POST',
        url: `/v1/assets/${id}/versions`,
        headers: as(w.sessions.skipper),
        payload: { filename: 'raft.bin', size: 4097 },
      });
      expect(refused.statusCode, refused.body).toBe(413);
      expect(refused.json().error.code).toBe('FILE_TOO_LARGE');
    });

    it('complete before any PUT is a 409, and delete sweeps a leftover staging object', async () => {
      const id = await newAsset(w.sessions.skipper, 'Radio parts list');
      const p = await presign(w.sessions.skipper, id);
      expect((await complete(w.sessions.skipper, p.version_id)).statusCode).toBe(409);
      const stagingKey = memStore().putToUrl(p.upload_url, A, 'text/plain');
      const del = await app.inject({ method: 'DELETE', url: `/v1/assets/${id}`, headers: as(w.sessions.skipper) });
      expect(del.statusCode, del.body).toBe(200);
      expect(memStore().objects.has(stagingKey)).toBe(false);
    });
  });

  describe('org scoping: org B never sees or touches org A files', () => {
    let assetId: string;
    let objectKey: string;
    let folderId: string;

    beforeAll(async () => {
      assetId = await newAsset(w.sessions.skipper, 'Skipper private log');
      objectKey = (await upload(w.sessions.skipper, assetId)).json().data.version.object_key;
      await sql`UPDATE bin_assets SET scan_status = 'clean' WHERE id = ${assetId}`;
      folderId = (
        await app.inject({ method: 'POST', url: '/v1/folders', headers: as(w.sessions.skipper), payload: { name: 'Minnow logs' } })
      ).json().data.id;
    });

    it('reads', async () => {
      const howell = as(w.sessions.howell);
      const list = await app.inject({ method: 'GET', url: '/v1/assets', headers: howell });
      expect(list.json().data.map((a: { id: string }) => a.id)).not.toContain(assetId);
      for (const url of [
        `/v1/assets/${assetId}`,
        `/v1/assets/${assetId}/raw`,
        `/v1/assets/${assetId}/versions`,
        `/v1/folders/${folderId}`,
      ]) {
        expect((await app.inject({ method: 'GET', url, headers: howell })).statusCode, url).toBe(404);
      }
      const folders = await app.inject({ method: 'GET', url: '/v1/folders', headers: howell });
      expect(folders.json().data.map((f: { id: string }) => f.id)).not.toContain(folderId);
    });

    it('writes', async () => {
      const howell = as(w.sessions.howell);
      expect((await upload(w.sessions.howell, assetId, Buffer.from('overwritten'))).statusCode).toBe(404);
      for (const x of [
        { method: 'PATCH', url: `/v1/assets/${assetId}`, payload: { name: 'Mine now' } },
        { method: 'POST', url: `/v1/assets/${assetId}/archive`, payload: undefined },
        { method: 'DELETE', url: `/v1/assets/${assetId}`, payload: undefined },
        { method: 'PATCH', url: `/v1/folders/${folderId}`, payload: { name: 'Mine now' } },
        { method: 'DELETE', url: `/v1/folders/${folderId}`, payload: undefined },
      ] as const) {
        const res = await app.inject({ method: x.method, url: x.url, headers: howell, payload: x.payload });
        expect(res.statusCode, `${x.method} ${x.url}: ${res.body}`).toBe(404);
      }
      const bulk = await app.inject({
        method: 'POST',
        url: '/v1/assets/bulk-delete',
        headers: howell,
        payload: { ids: [assetId] },
      });
      expect(bulk.statusCode).toBe(200);

      const [row] = await sql`SELECT name, archived_at FROM bin_assets WHERE id = ${assetId}`;
      expect(row).toMatchObject({ name: 'Skipper private log', archived_at: null });
      expect(memStore().objects.get(objectKey)?.body.equals(BYTES)).toBe(true);
      expect(await sql`SELECT id FROM bin_folders WHERE id = ${folderId}`).toHaveLength(1);
    });

    it('a user cannot pick another org with X-Org-Id', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/assets',
        headers: { ...as(w.sessions.howell), 'x-org-id': w.orgA },
      });
      expect(res.statusCode).toBe(403);
    });
  });
});
