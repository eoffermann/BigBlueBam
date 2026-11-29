import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { createInMemoryStorageDriver, StorageTimeoutError, type StorageDriver } from '@bigbluebam/storage';

// #494: downloadObjectToFile (the source file for ffmpeg in bin-transcode, assimp in
// bin-model-process, and pg_restore in restore-database) had no storage timeout. A storage that
// stopped sending mid-body hung the job and its concurrency-1 queue slot until the worker
// restarted, with no log line and no system_errors row. These tests run the real helper and the
// real jobs against a storage that stalls mid-body and one that never answers.

vi.mock('../src/utils/db.js', () => ({ getDb: vi.fn() }));
// The restore job shells out to psql for its temp-db cleanup; nothing here may reach a real one.
vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => {
    throw new Error('spawn is not available in this test');
  }),
}));

const { getDb } = await import('../src/utils/db.js');
const storage = await import('../src/utils/storage.js');
const { processBinTranscodeJob } = await import('../src/jobs/bin-transcode.job.js');
const { processBinModelProcessJob } = await import('../src/jobs/bin-model-process.job.js');
const { processRestoreJob } = await import('../src/jobs/restore-database.job.js');

const TIMEOUT = 40;
const dialect = new PgDialect();
interface Executed {
  text: string;
  params: unknown[];
}

function fakeDb(select: () => unknown[]) {
  const executed: Executed[] = [];
  const db = {
    execute: vi.fn(async (q: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(q);
      const flat = text.replace(/\s+/g, ' ').trim();
      executed.push({ text: flat, params });
      if (/^SELECT/i.test(flat)) return select();
      return [];
    }),
  };
  vi.mocked(getDb).mockReturnValue(db as never);
  return executed;
}

/** A GET that answers, sends one chunk, and then never sends another (nor ends). */
function stallsMidBody() {
  const bodies: PassThrough[] = [];
  const driver: StorageDriver = {
    ...createInMemoryStorageDriver(),
    getStream: async () => {
      const body = new PassThrough();
      body.write(Buffer.from('PGDMP-first-chunk-of-many'));
      bodies.push(body);
      return { stream: body, contentType: 'application/octet-stream', size: 1_000_000 };
    },
  };
  storage.__setWorkerStorageDriverForTests(driver);
  return bodies;
}

/** A GET that is accepted and never answered. */
function neverResponds() {
  const driver: StorageDriver = {
    ...createInMemoryStorageDriver(),
    getStream: () => new Promise<never>(() => undefined),
  };
  storage.__setWorkerStorageDriverForTests(driver);
}

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
const job = <T>(data: T) => ({ id: 'j1', data }) as unknown as Job<T>;
const errorRows = (ex: Executed[]) => ex.filter((e) => e.text.startsWith('INSERT INTO system_errors'));

let dir: string;

beforeEach(async () => {
  vi.clearAllMocks();
  storage.__setWorkerStorageTimeoutForTests(TIMEOUT);
  dir = await mkdtemp(join(tmpdir(), 'worker-download-'));
});

afterEach(async () => {
  storage.__setWorkerStorageTimeoutForTests(undefined);
  storage.__setWorkerStorageDriverForTests(undefined);
  await rm(dir, { recursive: true, force: true });
});

describe('downloadObjectToFile is bounded (#494)', () => {
  it('a body that stops mid-way throws StorageTimeoutError, destroys the stream, and removes the partial file', async () => {
    const bodies = stallsMidBody();
    const dest = join(dir, 'input');
    const t0 = Date.now();
    const err = await storage.downloadObjectToFile('k', dest).catch((e: unknown) => e);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(err).toBeInstanceOf(StorageTimeoutError);
    expect(err).toMatchObject({ code: 'STORAGE_TIMEOUT', operation: 'get' });
    expect(bodies[0]?.destroyed).toBe(true);
    expect(existsSync(dest)).toBe(false);
  });

  it('a GET that never answers throws StorageTimeoutError and leaves no file', async () => {
    neverResponds();
    const dest = join(dir, 'input');
    await expect(storage.downloadObjectToFile('k', dest)).rejects.toBeInstanceOf(StorageTimeoutError);
    expect(existsSync(dest)).toBe(false);
  });

  it('a body that keeps arriving is never cut off, however long the whole download takes', async () => {
    const body = new PassThrough();
    storage.__setWorkerStorageDriverForTests({
      ...createInMemoryStorageDriver(),
      getStream: async () => ({ stream: body, contentType: 'application/octet-stream', size: 6 }),
    });
    const dest = join(dir, 'slow');
    const done = storage.downloadObjectToFile('k', dest);
    // Six chunks, each well inside the gap budget, together several times longer than it.
    for (const c of ['a', 'b', 'c', 'd', 'e', 'f']) {
      await new Promise((r) => setTimeout(r, TIMEOUT / 2));
      body.write(c);
    }
    body.end();
    expect(await done).toBe(true);
    expect(existsSync(dest)).toBe(true);
  });
});

describe('the jobs that download to disk end and record the stall (#494)', () => {
  const newTempDirs = async (prefix: string, before: Set<string>) =>
    (await readdir(tmpdir())).filter((n) => n.startsWith(prefix) && !before.has(n));

  for (const [name, setup] of [
    ['stalls mid-body', stallsMidBody],
    ['never responds', neverResponds],
  ] as const) {
    it(`bin-transcode (storage ${name}): the sweep ends, the asset is marked error, the temp dir is gone, a row is recorded`, async () => {
      setup();
      const ex = fakeDb(() => [{ id: 'asset-1', object_key: 'org/bin/coconut.mp4', content_type: 'video/mp4' }]);
      const before = new Set(await readdir(tmpdir()));
      await processBinTranscodeJob(job({ asset_id: 'asset-1' }), {}, logger);
      expect(ex.some((e) => /^UPDATE bin_assets SET transcode_status = 'error'/.test(e.text))).toBe(true);
      const rows = errorRows(ex);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.params).toContain('bin-transcode');
      expect(rows[0]?.params).toContain('STORAGE_TIMEOUT');
      expect(await newTempDirs('bin-transcode-', before)).toEqual([]);
    });

    it(`bin-model-process (storage ${name}): the sweep ends, the asset is marked error, a row is recorded`, async () => {
      setup();
      const ex = fakeDb(() => [
        { id: 'asset-2', object_key: 'org/bin/raft.fbx', content_type: 'application/octet-stream', name: 'raft.fbx' },
      ]);
      const before = new Set(await readdir(tmpdir()));
      await processBinModelProcessJob(job({ asset_id: 'asset-2' }), {}, logger);
      expect(ex.some((e) => /^UPDATE bin_assets SET transcode_status = 'error'/.test(e.text))).toBe(true);
      const rows = errorRows(ex);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.params).toContain('bin-model-process');
      expect(rows[0]?.params).toContain('STORAGE_TIMEOUT');
      expect(await newTempDirs('bin-model-', before)).toEqual([]);
    });

    it(`restore-database (storage ${name}): the job fails, the restore row gets a plain message, the dump is gone, a row is recorded`, async () => {
      setup();
      const restoreId = '0f0e0d0c-0000-4000-8000-00000000a494';
      const ex = fakeDb(() => [{ storage_key: 'backups/platform/howell.dump', backup_id: 'b1' }]);
      const env = { DATABASE_URL: 'postgres://u:p@db:5432/bigbluebam' } as never;
      await expect(processRestoreJob(job({ restore_id: restoreId }), logger, env)).rejects.toBeInstanceOf(
        StorageTimeoutError,
      );
      const failed = ex.find((e) => e.text.startsWith("UPDATE platform_restores SET status = 'failed'"));
      expect(failed).toBeDefined();
      const shown = failed?.params.find((p) => typeof p === 'string' && p !== restoreId) as string;
      expect(shown).toMatch(/^The backup file stopped arriving from storage/);
      expect(shown).not.toMatch(/STORAGE_TIMEOUT|within \d+s/);
      const rows = errorRows(ex);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.params).toContain('restore-database');
      expect(rows[0]?.params).toContain('STORAGE_TIMEOUT');
      expect(existsSync(join(tmpdir(), `bbb-restore-${restoreId}.dump`))).toBe(false);
    });
  }
});
