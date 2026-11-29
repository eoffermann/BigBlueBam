import { describe, expect, it } from 'vitest';
import type { StorageDriver } from '@bigbluebam/storage';
import { destinationStat } from '../src/engine/objects.js';

// The mirror's records step asks the off-site destination whether a seal is already there. An
// off-site bucket is often given write-only credentials, whose HEAD answers AccessDenied; that
// must mean "unknown, copy it" and never end the pass (#480). Other storage trouble still throws.

const destStatting = (stat: () => Promise<unknown>) => ({ stat }) as unknown as StorageDriver;
const err = (code: string) => Object.assign(new Error(code), { code });

describe('mirror destination HEAD (#480)', () => {
  it('AccessDenied from write-only credentials answers "unknown, copy it"', async () => {
    expect(await destinationStat(destStatting(() => Promise.reject(err('AccessDenied'))), 'seals/x.json', 1_000)).toBeNull();
  });

  it('a present object answers its stat, a missing one null', async () => {
    const present = { key: 'seals/x.json', size: 3, integrity: 'e', modifiedAt: new Date(0) };
    expect(await destinationStat(destStatting(() => Promise.resolve(present)), 'seals/x.json', 1_000)).toBe(present);
    expect(await destinationStat(destStatting(() => Promise.resolve(null)), 'seals/x.json', 1_000)).toBeNull();
  });

  it('an outage, a bad key id or a missing bucket is still thrown', async () => {
    for (const code of ['ECONNREFUSED', 'SlowDown', 'InvalidAccessKeyId', 'NoSuchBucket']) {
      const e = err(code);
      await expect(destinationStat(destStatting(() => Promise.reject(e)), 'seals/x.json', 1_000)).rejects.toBe(e);
    }
  });
});
