// The per-process cap on background extractions (#450).
//
// POST /internal/run-extraction answers 202 and runs the chunk loop in the background. Nothing
// bounded how many such runs one process accepted, and each kept up to 32 MiB of contract text in
// memory and (before #450) one pooled, org-bound connection for its whole run, AI waits included.
// About 20 concurrent contracts took every connection in the pool and hung the API.
//
// Two changes close that. The engine now reserves a connection per database step (read, write a
// checkpoint, finalize) and holds none while it waits on the AI, so a run's steady-state pool use is
// zero. And this cap bounds how many runs one process carries at once: the route takes a slot
// before it claims the contract, and a start that finds none answers a retryable 429
// EXTRACTION_CAPACITY that the worker treats as back-off, so excess work waits in BullMQ and not
// in the pool queue or the heap.
//
// Sizing follows bastion-api (#201): the cap is derived from the pool size, never above a quarter
// of it, so even if every run is inside a database step at the same instant, three quarters of
// the pool stays free for requests.
//
// Dependency-free so the route tests load it directly.

export const DEFAULT_MAX_CONCURRENT_EXTRACTIONS = 4;

/** The cap a process runs with: the configured value, clamped to [1, poolMax / 4]. */
export function extractionSlotLimit(requested: number | undefined, poolMax: number): number {
  const ceiling = Math.max(1, Math.floor(poolMax / 4));
  const want = requested && Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : DEFAULT_MAX_CONCURRENT_EXTRACTIONS;
  return Math.min(Math.max(1, want), ceiling);
}

export interface ExtractionSlots {
  readonly limit: number;
  /** Runs holding a slot now. */
  active(): number;
  /** Take a slot, or null when all are taken. The returned release is idempotent. */
  tryAcquire(): (() => void) | null;
}

export function createExtractionSlots(limit: number): ExtractionSlots {
  let held = 0;
  return {
    limit,
    active: () => held,
    tryAcquire() {
      if (held >= limit) return null;
      held++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        held--;
      };
    },
  };
}
