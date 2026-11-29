import { describe, expect, it, vi } from 'vitest';
import { ALONE_RESERVE_MS, createExtractionSlots } from '../src/lib/extraction-slots.js';

// #463: the per-process slots also run a confined contract alone (so a death while it runs is its
// own) and, on SIGTERM, refuse new starts and interrupt every in-flight run.

describe('extraction slots: running alone and shutdown (#463)', () => {
  it('an alone start is admitted only with the process idle, and nothing else starts while it runs', () => {
    const slots = createExtractionSlots(4, () => 0);
    const alone = slots.tryAcquire({ alone: true });
    expect(alone).not.toBeNull();
    expect(slots.tryAcquire()).toBeNull();
    expect(slots.tryAcquire({ alone: true })).toBeNull();
    alone?.();
    expect(slots.tryAcquire()).not.toBeNull();
  });

  it('a refused alone start holds ordinary starts off so the running ones drain, then gets in', () => {
    const slots = createExtractionSlots(4, () => 1_000);
    const a = slots.tryAcquire();
    const b = slots.tryAcquire();
    expect(slots.tryAcquire({ alone: true })).toBeNull(); // two runs going: refused, and reserved
    expect(slots.tryAcquire()).toBeNull(); // ordinary starts wait while the reservation holds
    a?.();
    b?.();
    expect(slots.tryAcquire({ alone: true })).not.toBeNull(); // drained: the confined run starts
  });

  it('an unclaimed reservation lapses, so ordinary work is not held off forever', () => {
    let t = 1_000;
    const slots = createExtractionSlots(4, () => t);
    const a = slots.tryAcquire();
    expect(slots.tryAcquire({ alone: true })).toBeNull();
    expect(slots.tryAcquire()).toBeNull();
    t += ALONE_RESERVE_MS + 1; // the confined job never came back
    expect(slots.tryAcquire()).not.toBeNull();
    a?.();
  });

  it('interruptAll refuses new starts, interrupts every tracked run, and is bounded by its budget', async () => {
    const slots = createExtractionSlots(4);
    const r1 = slots.tryAcquire();
    const r2 = slots.tryAcquire();
    const r3 = slots.tryAcquire();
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
    expect(slots.tryAcquire()).toBeNull();
    expect(slots.tryAcquire({ alone: true })).toBeNull();
  });
});
