import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createInMemoryStorageDriver,
  StorageNotConfiguredError,
  type InMemoryStorageDriver,
  type StorageDriver,
} from '@bigbluebam/storage';

// Issue #176: the worker's storage helpers run on the shared @bigbluebam/storage
// driver (no private MinIO client, no default credentials). The tests inject an
// in-memory driver through the same hook production code reads from.
const storage = await import('../src/utils/storage.js');

let driver: InMemoryStorageDriver;
let dir: string;

beforeEach(async () => {
  driver = createInMemoryStorageDriver();
  storage.__setWorkerStorageDriverForTests(driver);
  dir = await mkdtemp(join(tmpdir(), 'worker-storage-'));
});

afterEach(async () => {
  storage.__setWorkerStorageDriverForTests(undefined);
  await rm(dir, { recursive: true, force: true });
});

describe('worker storage helpers on @bigbluebam/storage', () => {
  it('putObjectFromFile uploads a local file (the backup-upload path) with its content type', async () => {
    const src = join(dir, 'x.dump');
    await writeFile(src, Buffer.from('PGDMP-skipper'));
    await storage.putObjectFromFile('backups/platform/x.dump', src, 'application/octet-stream');
    const o = driver.objects.get('backups/platform/x.dump')!;
    expect(o.body.toString()).toBe('PGDMP-skipper');
    expect(o.contentType).toBe('application/octet-stream');
  });

  it('round-trips buffers, stats with content type, downloads to a file, lists and removes', async () => {
    await storage.putObjectBuffer('blip/caps/1.jpg', Buffer.from('jpeg'), 'image/jpeg');
    await storage.putObjectBuffer('blip/caps/2.jpg', Buffer.from('jpeg2'), 'image/jpeg');
    expect(await storage.statObject('blip/caps/1.jpg')).toEqual({ size: 4, contentType: 'image/jpeg' });
    expect((await storage.getObjectBuffer('blip/caps/2.jpg'))!.toString()).toBe('jpeg2');
    const dest = join(dir, 'out.jpg');
    expect(await storage.downloadObjectToFile('blip/caps/1.jpg', dest)).toBe(true);
    expect((await readFile(dest)).toString()).toBe('jpeg');
    expect((await storage.listObjectKeys('blip/caps/')).sort()).toEqual(['blip/caps/1.jpg', 'blip/caps/2.jpg']);
    expect(await storage.listObjectKeys('blip/caps/', 1)).toHaveLength(1);
    await storage.removeObject('blip/caps/1.jpg');
    expect(await storage.statObject('blip/caps/1.jpg')).toBeNull();
  });

  it('object reads answer null / false for a missing object (the only not-there answer)', async () => {
    expect(await storage.statObject('nope')).toBeNull();
    expect(await storage.getObjectBuffer('nope')).toBeNull();
    expect(await storage.downloadObjectToFile('nope', join(dir, 'n'))).toBe(false);
  });

  // #469: an outage used to read as "deleted", so the bulwark extract job reported the contract's
  // file gone and set it failed. Storage trouble is now thrown, so BullMQ retries.
  it('object reads THROW on storage trouble instead of answering not-found', async () => {
    await storage.putObjectBuffer('k', Buffer.from('x'), 'text/plain');
    const outage = Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:9000'), { code: 'ECONNREFUSED' });
    const down: StorageDriver = {
      ...driver,
      getStream: () => Promise.reject(outage),
      stat: () => Promise.reject(outage),
    };
    storage.__setWorkerStorageDriverForTests(down);
    await expect(storage.getObjectBuffer('k')).rejects.toBe(outage);
    await expect(storage.statObject('k')).rejects.toBe(outage);
    await expect(storage.downloadObjectToFile('k', join(dir, 'k'))).rejects.toBe(outage);
    const denied = Object.assign(new Error('Access Denied'), { code: 'AccessDenied' });
    storage.__setWorkerStorageDriverForTests({ ...driver, getStream: () => Promise.reject(denied) });
    await expect(storage.getObjectBuffer('k')).rejects.toBe(denied);
  });

  // #490: the cap recovery used a stat, which passes for objects whose GET keeps failing.
  it('readFirstByte does a ranged read: true when a byte reads, false when missing, throws on trouble', async () => {
    await storage.putObjectBuffer('k', Buffer.from('coconut'), 'text/plain');
    await storage.putObjectBuffer('empty', Buffer.alloc(0), 'text/plain');
    const ranges: Array<[string, number, number]> = [];
    const getRange = driver.getRange?.bind(driver);
    if (!getRange) throw new Error('the in-memory driver has getRange');
    storage.__setWorkerStorageDriverForTests({
      ...driver,
      getRange: (key: string, start: number, end: number) => {
        ranges.push([key, start, end]);
        return getRange(key, start, end);
      },
    });
    expect(await storage.readFirstByte('k')).toBe(true);
    expect(ranges).toEqual([['k', 0, 0]]);
    expect(await storage.readFirstByte('empty')).toBe(true);
    expect(await storage.readFirstByte('nope')).toBe(false);

    // HEAD answers, GET does not: the case a stat-based check let through.
    const archived = Object.assign(new Error('The operation is not valid for the object storage class'), {
      code: 'InvalidObjectState',
    });
    storage.__setWorkerStorageDriverForTests({ ...driver, getRange: () => Promise.reject(archived) });
    expect(await storage.statObject('k')).not.toBeNull();
    await expect(storage.readFirstByte('k')).rejects.toBe(archived);

    // S3 answers a range on an empty object with 416 InvalidRange: the object was served.
    const invalidRange = Object.assign(new Error('The requested range is not satisfiable'), { code: 'InvalidRange' });
    storage.__setWorkerStorageDriverForTests({ ...driver, getRange: () => Promise.reject(invalidRange) });
    expect(await storage.readFirstByte('empty')).toBe(true);

    // A driver without getRange falls back to a GET stopped at the first chunk.
    storage.__setWorkerStorageDriverForTests({ ...driver, getRange: undefined });
    expect(await storage.readFirstByte('k')).toBe(true);
  });

  it('without storage configured: object reads and writes throw STORAGE_NOT_CONFIGURED, sweeps degrade', async () => {
    storage.__setWorkerStorageDriverForTests(null);
    await expect(storage.getObjectBuffer('k')).rejects.toBeInstanceOf(StorageNotConfiguredError);
    await expect(storage.statObject('k')).rejects.toBeInstanceOf(StorageNotConfiguredError);
    await expect(storage.readFirstByte('k')).rejects.toBeInstanceOf(StorageNotConfiguredError);
    await expect(storage.downloadObjectToFile('k', join(dir, 'k'))).rejects.toBeInstanceOf(StorageNotConfiguredError);
    expect(await storage.listObjectKeys('p/')).toEqual([]);
    expect(await storage.presignedGetUrl('k')).toBeNull();
    await expect(storage.putObjectBuffer('k', Buffer.from('x'), 'text/plain')).rejects.toBeInstanceOf(
      StorageNotConfiguredError,
    );
  });

  it('the worker env has no default S3 credentials', () => {
    const env = storage.workerStorageEnv();
    if (!process.env.S3_ACCESS_KEY) expect(env.S3_ACCESS_KEY).toBeUndefined();
    if (!process.env.S3_SECRET_KEY) expect(env.S3_SECRET_KEY).toBeUndefined();
  });
});
