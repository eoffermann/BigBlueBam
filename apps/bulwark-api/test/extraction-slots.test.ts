import { describe, expect, it, vi } from 'vitest';
import {
  ALONE_RESERVATION_KEY,
  ALONE_RESERVE_MS,
  ALONE_WAIT_WARN_MS,
  type AloneReservationRedis,
  createExtractionSlots,
  memoryAloneReservationStore,
  redisAloneReservationStore,
} from '../src/lib/extraction-slots.js';

// #463: the per-process slots also run a confined contract alone (so a death while it runs is its
// own) and, on SIGTERM, refuse new starts and interrupt every in-flight run.

describe('extraction slots: running alone and shutdown (#463)', () => {
  it('an alone start is admitted only with the process idle, and nothing else starts while it runs', async () => {
    const slots = createExtractionSlots(4, () => 0);
    const alone = await slots.tryAcquire({ alone: true });
    expect(alone).not.toBeNull();
    expect(await slots.tryAcquire()).toBeNull();
    expect(await slots.tryAcquire({ alone: true })).toBeNull();
    alone?.();
    expect(await slots.tryAcquire()).not.toBeNull();
  });

  it('a refused alone start holds ordinary starts off so the running ones drain, then gets in', async () => {
    const slots = createExtractionSlots(4, () => 1_000);
    const a = await slots.tryAcquire();
    const b = await slots.tryAcquire();
    expect(await slots.tryAcquire({ alone: true })).toBeNull(); // two runs going: refused, and reserved
    expect(await slots.tryAcquire()).toBeNull(); // ordinary starts wait while the reservation holds
    a?.();
    b?.();
    expect(await slots.tryAcquire({ alone: true })).not.toBeNull(); // drained: the confined run starts
  });

  it('an unclaimed reservation lapses, so ordinary work is not held off forever', async () => {
    let t = 1_000;
    const slots = createExtractionSlots(4, () => t);
    const a = await slots.tryAcquire();
    expect(await slots.tryAcquire({ alone: true })).toBeNull();
    expect(await slots.tryAcquire()).toBeNull();
    t += ALONE_RESERVE_MS + 1; // the confined job never came back
    expect(await slots.tryAcquire()).not.toBeNull();
    a?.();
  });

  it('interruptAll refuses new starts, interrupts every tracked run, and is bounded by its budget', async () => {
    const slots = createExtractionSlots(4);
    const r1 = await slots.tryAcquire();
    const r2 = await slots.tryAcquire();
    const r3 = await slots.tryAcquire();
    const quick = vi.fn(async () => true);
    const alreadyDone = vi.fn(async () => false);
    const hung = vi.fn(() => new Promise<boolean>(() => {}));
    const pending = new Promise<void>(() => {});
    slots.track('run-1', quick, pending);
    slots.track('run-2', alreadyDone, pending);
    slots.track('run-3', hung, pending);
    // A run that already ended is no longer tracked.
    const ended = vi.fn(async () => true);
    slots.track('run-4', ended, Promise.resolve());
    await Promise.resolve();
    await Promise.resolve();

    const started = Date.now();
    const out = await slots.interruptAll(50);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(out).toEqual({ interrupted: 1, pending: 1 });
    expect(quick).toHaveBeenCalledTimes(1);
    expect(hung).toHaveBeenCalledTimes(1);
    expect(ended).not.toHaveBeenCalled();
    expect(slots.closed()).toBe(true);
    r1?.();
    r2?.();
    r3?.();
    expect(await slots.tryAcquire()).toBeNull();
    expect(await slots.tryAcquire({ alone: true })).toBeNull();
  });
});

/** A Redis fake with real PX/NX semantics over a shared clock, so two "replicas" share one key. */
function fakeRedis(clock: () => number): AloneReservationRedis & { raw: Map<string, { v: string; until: number }> } {
  const raw = new Map<string, { v: string; until: number }>();
  const live = (k: string) => {
    const e = raw.get(k);
    if (e && e.until <= clock()) raw.delete(k);
    return raw.get(k) ?? null;
  };
  return {
    raw,
    async set(k, v, _px, ttl, _nx) {
      if (live(k)) return null;
      raw.set(k, { v, until: clock() + ttl });
      return 'OK';
    },
    async get(k) {
      return live(k)?.v ?? null;
    },
    async pexpire(k, ttl) {
      const e = live(k);
      if (!e) return 0;
      e.until = clock() + ttl;
      return 1;
    },
    async del(k) {
      return raw.delete(k) ? 1 : 0;
    },
  };
}

// #471: with several replicas behind a load balancer, the worker's retries of one confined job land
// on any replica. The reservation used to live in the replica that refused, so it was renewed only
// when a retry came back to that replica, and the confined contract starved.
describe('extraction slots: the run-alone reservation is shared across replicas (#471)', () => {
  for (const [name, makeStore] of [
    ['redis store', (clock: () => number) => redisAloneReservationStore(fakeRedis(clock))],
    ['memory store', (clock: () => number) => memoryAloneReservationStore(clock)],
  ] as const) {
    it(`${name}: a refusal on replica A holds ordinary starts off on replica B too, and B admits the confined run once idle`, async () => {
      let t = 1_000;
      const clock = () => t;
      const store = makeStore(clock);
      const a = createExtractionSlots(2, { now: clock, reservations: store });
      const b = createExtractionSlots(2, { now: clock, reservations: store });
      const a1 = await a.tryAcquire({ contractId: 'ord-1' });
      const b1 = await b.tryAcquire({ contractId: 'ord-2' });
      expect(a1).not.toBeNull();
      expect(b1).not.toBeNull();

      // The confined job's first try reaches A: refused, and the whole fleet is reserved.
      expect(await a.tryAcquire({ alone: true, contractId: 'confined' })).toBeNull();
      expect(await b.tryAcquire({ contractId: 'ord-3' })).toBeNull(); // B has a free slot but refuses
      expect(await a.tryAcquire({ contractId: 'ord-4' })).toBeNull();

      // Its retries now reach B only. Each renews the shared reservation, so it never lapses.
      t += ALONE_RESERVE_MS - 1_000;
      expect(await b.tryAcquire({ alone: true, contractId: 'confined' })).toBeNull();
      t += ALONE_RESERVE_MS - 1_000;
      expect(await a.tryAcquire({ contractId: 'ord-5' })).toBeNull(); // still held, 2 windows on

      // B drains; the next retry, on B, is admitted and clears the reservation for the fleet.
      b1?.();
      const confined = await b.tryAcquire({ alone: true, contractId: 'confined' });
      expect(confined).not.toBeNull();
      expect(await store.current()).toBeNull();
      expect(await b.tryAcquire({ contractId: 'ord-6' })).toBeNull(); // B is the confined run's alone
      const a2 = await a.tryAcquire({ contractId: 'ord-7' }); // A resumes ordinary work
      expect(a2).not.toBeNull();
      a1?.();
      a2?.();
      confined?.();
    });
  }

  it('one contract holds the reservation at a time; a second confined contract is still admitted by an idle replica', async () => {
    let t = 0;
    const clock = () => t;
    const redis = fakeRedis(clock);
    const store = redisAloneReservationStore(redis);
    const a = createExtractionSlots(2, { now: clock, reservations: store });
    const b = createExtractionSlots(2, { now: clock, reservations: store });
    const a1 = await a.tryAcquire();
    expect(await a.tryAcquire({ alone: true, contractId: 'c-1' })).toBeNull();
    t += 5_000;
    expect(await a.tryAcquire({ alone: true, contractId: 'c-2' })).toBeNull();
    expect(await store.current()).toEqual({ contractId: 'c-1', since: 0 }); // c-2 did not take it over
    const c2 = await b.tryAcquire({ alone: true, contractId: 'c-2' }); // B is idle
    expect(c2).not.toBeNull();
    expect(await store.current()).toEqual({ contractId: 'c-1', since: 0 }); // c-2 cannot drop c-1's
    expect(redis.raw.has(ALONE_RESERVATION_KEY)).toBe(true);
    a1?.();
    c2?.();
  });

  it('a reservation whose job never returns lapses fleet-wide', async () => {
    let t = 0;
    const clock = () => t;
    const store = redisAloneReservationStore(fakeRedis(clock));
    const a = createExtractionSlots(2, { now: clock, reservations: store });
    const b = createExtractionSlots(2, { now: clock, reservations: store });
    const a1 = await a.tryAcquire();
    expect(await a.tryAcquire({ alone: true, contractId: 'gone' })).toBeNull();
    expect(await b.tryAcquire()).toBeNull();
    t += ALONE_RESERVE_MS + 1;
    expect(await b.tryAcquire()).not.toBeNull();
    a1?.();
  });

  it('a long wait is logged once, with how long the contract has waited', async () => {
    let t = 0;
    const clock = () => t;
    const onAloneWaiting = vi.fn();
    const store = redisAloneReservationStore(fakeRedis(clock));
    const a = createExtractionSlots(2, { now: clock, reservations: store, onAloneWaiting });
    const a1 = await a.tryAcquire();
    while (t <= ALONE_WAIT_WARN_MS + 60_000) {
      expect(await a.tryAcquire({ alone: true, contractId: 'slow' })).toBeNull();
      t += 30_000; // the worker's retry interval
    }
    expect(onAloneWaiting).toHaveBeenCalledTimes(1);
    const [waitingContract, waitedMs] = onAloneWaiting.mock.calls[0] ?? [];
    expect(waitingContract).toBe('slow');
    expect(waitedMs).toBeGreaterThanOrEqual(ALONE_WAIT_WARN_MS);
    a1?.();
  });

  it('with Redis unreachable a replica falls back to its own reservation and reports it', async () => {
    const down: AloneReservationRedis = {
      set: () => Promise.reject(new Error('ECONNREFUSED')),
      get: () => Promise.reject(new Error('ECONNREFUSED')),
      pexpire: () => Promise.reject(new Error('ECONNREFUSED')),
      del: () => Promise.reject(new Error('ECONNREFUSED')),
    };
    const onStoreError = vi.fn();
    const a = createExtractionSlots(2, { now: () => 0, reservations: redisAloneReservationStore(down), onStoreError });
    const a1 = await a.tryAcquire(); // ordinary start still works with the store down
    expect(a1).not.toBeNull();
    expect(await a.tryAcquire({ alone: true, contractId: 'c' })).toBeNull();
    expect(await a.tryAcquire()).toBeNull(); // held off by the local fallback reservation
    a1?.();
    expect(await a.tryAcquire({ alone: true, contractId: 'c' })).not.toBeNull();
    expect(onStoreError).toHaveBeenCalled();
  });
});
