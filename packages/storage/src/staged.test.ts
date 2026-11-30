import { describe, it, expect } from 'vitest';
import { createInMemoryStorageDriver } from './memory-driver.js';
import { StorageTimeoutError } from './errors.js';
import {
  DEFAULT_PRESIGN_PUT_TTL_SECONDS,
  StagedCopyUnsupportedError,
  StagedObjectChangedError,
  StagedObjectNotLandedError,
  StagedObjectTooLargeError,
  materializeStagedObject,
} from './staged.js';

const STAGING = 'app/staging/1-sighting.pdf';
const FINAL = 'app/uploads/1-sighting.pdf';

async function seeded(body = 'Smoke on the horizon') {
  const d = createInMemoryStorageDriver();
  await d.put(STAGING, Buffer.from(body));
  return d;
}

describe('materializeStagedObject (#498)', () => {
  it('copies the staged bytes, removes the staging object and returns the real size', async () => {
    const d = await seeded();
    const r = await materializeStagedObject(d, { stagingKey: STAGING, finalKey: FINAL });
    expect(r.outcome).toBe('copied');
    expect(r.outcome === 'copied' && r.final.size).toBe(20);
    expect(d.objects.get(FINAL)?.body.toString()).toBe('Smoke on the horizon');
    expect(d.objects.has(STAGING)).toBe(false);
    expect(DEFAULT_PRESIGN_PUT_TTL_SECONDS).toBe(120);
  });

  it('reports not_staged when nothing was PUT', async () => {
    const d = createInMemoryStorageDriver();
    expect(await materializeStagedObject(d, { stagingKey: STAGING, finalKey: FINAL })).toEqual({ outcome: 'not_staged' });
  });

  it('refuses an over-limit staged object before copying anything, and deletes it', async () => {
    const d = await seeded('x'.repeat(11));
    let claimed = false;
    const err = await materializeStagedObject(d, {
      stagingKey: STAGING,
      finalKey: FINAL,
      maxBytes: 10,
      beforeCopy: async () => {
        claimed = true;
      },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(StagedObjectTooLargeError);
    expect(err).toMatchObject({ statusCode: 413, code: 'FILE_TOO_LARGE', size: 11, maxBytes: 10 });
    expect(claimed).toBe(false);
    expect(d.objects.has(FINAL)).toBe(false);
    expect(d.objects.has(STAGING)).toBe(false);
  });

  it('accepts an object exactly at the limit', async () => {
    const d = await seeded('x'.repeat(10));
    const r = await materializeStagedObject(d, { stagingKey: STAGING, finalKey: FINAL, maxBytes: 10 });
    expect(r.outcome).toBe('copied');
  });

  it('keepExistingFinal never rewrites an object already at the final key', async () => {
    const d = await seeded('new bytes');
    await d.put(FINAL, Buffer.from('original'));
    const r = await materializeStagedObject(d, { stagingKey: STAGING, finalKey: FINAL, keepExistingFinal: true });
    expect(r.outcome).toBe('final_exists');
    expect(d.objects.get(FINAL)?.body.toString()).toBe('original');
    expect(d.objects.has(STAGING)).toBe(false);
  });

  it('bytes swapped after the inspection fail the ifMatch: nothing lands at the final key', async () => {
    const d = await seeded('version A');
    const err = await materializeStagedObject(d, {
      stagingKey: STAGING,
      finalKey: FINAL,
      beforeCopy: async () => {
        await d.put(STAGING, Buffer.from('version B'));
      },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(StagedObjectChangedError);
    expect(d.objects.has(FINAL)).toBe(false);
    // The staging object stays, so a retry promotes the bytes as they are now.
    expect(d.objects.get(STAGING)?.body.toString()).toBe('version B');
  });

  it('removes a partial copy (the final key does not hold the inspected object)', async () => {
    const d = await seeded('the whole file');
    d.copyTo = async (dest) => {
      d.objects.set(dest, { body: Buffer.from('the wh'), contentType: 'application/pdf', modifiedAt: new Date() });
    };
    const err = await materializeStagedObject(d, { stagingKey: STAGING, finalKey: FINAL }).catch((e) => e);
    expect(err).toBeInstanceOf(StagedObjectNotLandedError);
    expect(d.objects.has(FINAL)).toBe(false);
    expect(d.objects.has(STAGING)).toBe(true);
  });

  it('removes what landed when the copy throws after writing', async () => {
    const d = await seeded();
    d.copyTo = async (dest, src) => {
      const source = d.objects.get(src);
      if (source) d.objects.set(dest, { ...source, modifiedAt: new Date() });
      throw new Error('connection reset');
    };
    await expect(materializeStagedObject(d, { stagingKey: STAGING, finalKey: FINAL })).rejects.toThrow('connection reset');
    expect(d.objects.has(FINAL)).toBe(false);
  });

  it('#506: a caller that lost its claim (stillOwned false) never deletes the final key', async () => {
    // Another holder took the key over and committed the object at the final key; this caller's
    // copy then reported failure. Deleting the final key now would delete the other's attachment.
    const d = await seeded();
    d.copyTo = async (dest, src) => {
      const source = d.objects.get(src);
      if (source) d.objects.set(dest, { ...source, modifiedAt: new Date() });
      throw new Error('connection reset');
    };
    const asked: number[] = [];
    await expect(
      materializeStagedObject(d, {
        stagingKey: STAGING,
        finalKey: FINAL,
        stillOwned: async () => {
          asked.push(1);
          return false;
        },
      }),
    ).rejects.toThrow('connection reset');
    expect(asked.length).toBeGreaterThan(0);
    expect(d.objects.get(FINAL)?.body.toString()).toBe('Smoke on the horizon');
  });

  it('#506: a stillOwned that throws is treated as lost, and a lost claim leaves the staging object too', async () => {
    const d = await seeded();
    const r = await materializeStagedObject(d, {
      stagingKey: STAGING,
      finalKey: FINAL,
      stillOwned: async () => {
        throw new Error('database unreachable');
      },
    });
    expect(r.outcome).toBe('copied');
    expect(d.objects.has(FINAL)).toBe(true);
    expect(d.objects.has(STAGING)).toBe(true);
  });

  it('#506: a caller that still owns its claim removes a failed copy, as without stillOwned', async () => {
    const d = await seeded();
    d.copyTo = async (dest, src) => {
      const source = d.objects.get(src);
      if (source) d.objects.set(dest, { ...source, modifiedAt: new Date() });
      throw new Error('connection reset');
    };
    await expect(
      materializeStagedObject(d, { stagingKey: STAGING, finalKey: FINAL, stillOwned: async () => true }),
    ).rejects.toThrow('connection reset');
    expect(d.objects.has(FINAL)).toBe(false);
  });

  it('bounds a copy that never answers with StorageTimeoutError', async () => {
    const d = await seeded();
    d.copyTo = () => new Promise<void>(() => undefined);
    const err = await materializeStagedObject(d, { stagingKey: STAGING, finalKey: FINAL, copyTimeoutMs: 20 }).catch((e) => e);
    expect(err).toBeInstanceOf(StorageTimeoutError);
    expect(d.objects.has(FINAL)).toBe(false);
  });

  it('bounds a stat that never answers', async () => {
    const d = await seeded();
    d.stat = () => new Promise(() => undefined);
    await expect(materializeStagedObject(d, { stagingKey: STAGING, finalKey: FINAL, timeoutMs: 20 })).rejects.toBeInstanceOf(
      StorageTimeoutError,
    );
  });

  it('refuses a provider without server-side copy, before the claim runs', async () => {
    const d = await seeded();
    (d as { copyTo?: unknown }).copyTo = undefined;
    let claimed = false;
    await expect(
      materializeStagedObject(d, {
        stagingKey: STAGING,
        finalKey: FINAL,
        beforeCopy: async () => {
          claimed = true;
        },
      }),
    ).rejects.toBeInstanceOf(StagedCopyUnsupportedError);
    expect(claimed).toBe(false);
  });
});
