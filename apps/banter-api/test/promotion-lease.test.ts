/**
 * #506: the Banter promotion lease used to be one fixed 15-minute lease taken once for up to 20
 * sequential copies and never renewed. A slow promotion outlived it, a re-post took the key over,
 * and the first post's failure path then deleted the final object the re-post had committed.
 *
 * The lease is now short and renewed before each key (and before each copy and delete) through
 * `ownsKey`, and every delete the promotion makes is skipped once the lease is lost. These tests
 * drive the real promotion (materializeStagedUploads over the shared materializeStagedObject) with
 * an in-memory object store, a fake clock, and a lease table that follows the SQL's rules: a lease
 * is taken only when free or lapsed, and renewed only by the token that holds it
 * (renewGrantLeases). The SQL itself is covered by upload-grants.db.test.ts.
 */
import { describe, it, expect, vi } from 'vitest';
import { StorageTimeoutError, createInMemoryStorageDriver, type InMemoryStorageDriver } from '@bigbluebam/storage';

// upload-grants.ts is imported for its lease constants only; its SQL runs in upload-grants.db.test.ts.
vi.mock('../src/db/index.js', () => ({ db: {} }));

import { UploadLeaseLostError, banterStagingKey, materializeStagedUploads } from '../src/lib/staged-uploads.js';
import { MATERIALIZE_LEASE_HEARTBEAT_MS, MATERIALIZE_LEASE_SECONDS } from '../src/lib/upload-grants.js';

const LEASE_MS = MATERIALIZE_LEASE_SECONDS * 1000;

const k = (n: number) => `banter/uploads/0000000${n}-castaway-log-${n}.pdf`;

/** The banter_upload_grants lease columns, on a fake clock. */
function leaseTable() {
  const clock = { now: 0 };
  const rows = new Map<string, { token: string | null; until: number }>();
  return {
    clock,
    rows,
    /** leaseGrantsForPromotion: free or lapsed keys are leased; others are busy. */
    lease(keys: string[], token: string) {
      const leased: string[] = [];
      const busy: string[] = [];
      for (const key of keys) {
        const r = rows.get(key);
        if (!r || r.until <= clock.now) {
          rows.set(key, { token, until: clock.now + LEASE_MS });
          leased.push(key);
        } else busy.push(key);
      }
      return { leased, busy };
    },
    /** renewGrantLeases([key], token) as ownsKey: token-guarded, extends from now. */
    ownsKey(token: string, log?: string[]) {
      return async (key: string) => {
        log?.push(`renew ${key}`);
        const r = rows.get(key);
        if (!r || r.token !== token) return false;
        r.until = clock.now + LEASE_MS;
        return true;
      };
    },
  };
}

function stagingOf(key: string): string {
  const staging = banterStagingKey(key);
  if (!staging) throw new Error(`not a Banter upload key: ${key}`);
  return staging;
}

/** The in-memory driver's own copy, to wrap with a slow or failing one. */
function copyOf(store: InMemoryStorageDriver): NonNullable<InMemoryStorageDriver['copyTo']> {
  const copy = store.copyTo;
  if (!copy) throw new Error('the in-memory driver has no copyTo');
  return copy.bind(store);
}

async function stage(store: InMemoryStorageDriver, key: string, body: string) {
  await store.put(stagingOf(key), Buffer.from(body));
}

describe('Banter promotion lease (#506)', () => {
  it('renews the lease before each key, so three slow copies outlast one lease period without losing it', async () => {
    const store = createInMemoryStorageDriver();
    const leases = leaseTable();
    const keys = [k(1), k(2), k(3)];
    for (const key of keys) await stage(store, key, `log of ${key}`);
    expect(leases.lease(keys, 'post-a').leased).toEqual(keys);

    const log: string[] = [];
    const realCopy = copyOf(store);
    store.copyTo = async (dest, src, opts) => {
      log.push(`copy ${dest}`);
      leases.clock.now += 100_000; // each copy takes 100 s: 300 s in all, well past one 120 s lease
      // Without renewal, a re-post at this point would find the lease lapsed and take the key.
      expect(leases.rows.get(dest)?.until ?? -1).toBeGreaterThanOrEqual(leases.clock.now);
      return realCopy(dest, src, opts);
    };

    const sizes = await materializeStagedUploads(store, keys, { ownsKey: leases.ownsKey('post-a', log) });
    expect([...sizes.keys()]).toEqual(keys);
    // Each key is renewed before any work on it, again right before its copy, then copied; the
    // renewals interleave with the copies instead of happening once up front.
    const firstCopy = (key: string) => log.indexOf(`copy ${key}`);
    for (const key of keys) {
      const renewals = log.flatMap((line, i) => (line === `renew ${key}` ? [i] : []));
      expect(renewals.length).toBeGreaterThanOrEqual(2);
      expect(renewals[0] ?? Number.POSITIVE_INFINITY).toBeLessThan(firstCopy(key));
    }
    expect(log.indexOf(`renew ${k(2)}`)).toBeGreaterThan(firstCopy(k(1)));
    expect(log.indexOf(`renew ${k(3)}`)).toBeGreaterThan(firstCopy(k(2)));
    // The last key, copied 300 s after the post leased it, is still held: one 120 s lease taken
    // up front would have lapsed during the second copy. (Keys already copied are kept alive by
    // the route's heartbeat, MATERIALIZE_LEASE_HEARTBEAT_MS.)
    expect(leases.clock.now).toBeGreaterThan(2 * LEASE_MS);
    expect(leases.lease([k(3)], 'post-b')).toEqual({ leased: [], busy: [k(3)] });
  });

  it('stops before copying the next key once the lease is lost, and copies nothing more', async () => {
    const store = createInMemoryStorageDriver();
    const leases = leaseTable();
    const keys = [k(1), k(2)];
    for (const key of keys) await stage(store, key, `log of ${key}`);
    leases.lease(keys, 'post-a');
    const realCopy = copyOf(store);
    store.copyTo = async (dest, src, opts) => {
      await realCopy(dest, src, opts);
      // The holder stalled past its lease and another post took key 2 over.
      leases.clock.now += LEASE_MS + 1;
      expect(leases.lease([k(2)], 'post-b').leased).toEqual([k(2)]);
    };
    const err = await materializeStagedUploads(store, keys, { ownsKey: leases.ownsKey('post-a') }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadLeaseLostError);
    expect((err as UploadLeaseLostError).key).toBe(k(2));
    expect(await store.stat(k(2))).toBeNull();
    expect(await store.stat(stagingOf(k(2)))).not.toBeNull(); // left for post B
  });

  it('a lapsed lease and a concurrent re-post never delete the committed final object', async () => {
    // The issue's scenario: post A's copy of K lands but its timeout fires first. Meanwhile A's
    // lease lapsed and post B took K over, found the final object, and committed a message naming
    // it. A's failure path must not delete it.
    const store = createInMemoryStorageDriver();
    const leases = leaseTable();
    const K = k(7);
    await stage(store, K, 'Rescue sighting at dawn');
    expect(leases.lease([K], 'post-a').leased).toEqual([K]);

    const committed: string[] = [];
    const realCopy = copyOf(store);
    let rePosted = false;
    store.copyTo = async (dest, src, opts) => {
      await realCopy(dest, src, opts); // the bytes reach the store...
      if (!rePosted) {
        rePosted = true;
        leases.clock.now += LEASE_MS + 5_000; // ...long after A's lease lapsed (no heartbeat got through)
        // Post B: takes the lapsed lease, finds the final object (final_exists), commits.
        expect(leases.lease([K], 'post-b').leased).toEqual([K]);
        const sizes = await materializeStagedUploads(store, [K], { ownsKey: leases.ownsKey('post-b') });
        expect(sizes.get(K)).toBe(23);
        committed.push(K);
        // ...and A's copy timeout fires only now.
        throw new StorageTimeoutError('copy', 300_000);
      }
    };

    await expect(materializeStagedUploads(store, [K], { ownsKey: leases.ownsKey('post-a') })).rejects.toBeInstanceOf(
      StorageTimeoutError,
    );
    expect(committed).toEqual([K]);
    const final = await store.stat(K);
    expect(final?.size).toBe(23);
    expect(store.objects.get(K)?.body.toString()).toBe('Rescue sighting at dawn');
  });

  it('a holder that still owns the key removes its own failed copy, as before', async () => {
    const store = createInMemoryStorageDriver();
    const leases = leaseTable();
    const K = k(8);
    await stage(store, K, 'Coconut count: 412');
    leases.lease([K], 'post-a');
    const realCopy = copyOf(store);
    store.copyTo = async (dest, src, opts) => {
      await realCopy(dest, src, opts);
      throw new StorageTimeoutError('copy', 300_000);
    };
    await expect(materializeStagedUploads(store, [K], { ownsKey: leases.ownsKey('post-a') })).rejects.toBeInstanceOf(
      StorageTimeoutError,
    );
    expect(await store.stat(K)).toBeNull();
  });

  it('a crashed post leaves only a short lease: the key is free for a re-post once it lapses', () => {
    const leases = leaseTable();
    const K = k(9);
    leases.lease([K], 'post-that-crashed');
    // The pod died; nothing renews or releases the lease.
    leases.clock.now += LEASE_MS - 1;
    expect(leases.lease([K], 'post-b').busy).toEqual([K]);
    leases.clock.now += 2;
    expect(leases.lease([K], 'post-b').leased).toEqual([K]);
    // Short (minutes, not the old 15), and the live holder's heartbeat beats well inside it.
    expect(MATERIALIZE_LEASE_SECONDS).toBeLessThanOrEqual(2 * 60);
    expect(MATERIALIZE_LEASE_HEARTBEAT_MS * 3).toBeLessThan(LEASE_MS);
  });
});
