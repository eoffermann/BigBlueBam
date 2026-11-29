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

// #463: two more jobs for the per-process slots.
//
// Running alone. A contract whose run died while it may have shared the process with other runs is
// confined (bulwark_contracts.extraction_run_alone): its next run takes the process to itself, so if
// it dies again the death is its own. An alone start is admitted only when no run holds a slot, and
// while it runs nothing else starts. A refused alone start reserves the process for ALONE_RESERVE_MS
// (renewed by each retry, every 30 s from the worker), during which ordinary starts are refused too,
// so the running ones drain and the confined run is not starved.
//
// Shutdown. Each started run registers its interrupt. On SIGTERM, close() refuses every new start and
// interruptAll() gives each in-flight run up (run row 'interrupted', claim expired), so a deploy or
// restart is never counted as a crashing document.

/** How long a refused alone start holds ordinary starts off (renewed by each retry). */
export const ALONE_RESERVE_MS = 2 * 60_000;

export interface AcquireOptions {
  /** The run must have the process to itself (#463). */
  alone?: boolean;
}

export interface ExtractionSlots {
  readonly limit: number;
  /** Runs holding a slot now. */
  active(): number;
  /**
   * Take a slot, or null when none is free (or the process is closing, or reserved for a run that
   * must start alone). The returned release is idempotent.
   */
  tryAcquire(opts?: AcquireOptions): (() => void) | null;
  /** True once close() ran: the process is stopping and starts nothing. */
  closed(): boolean;
  /** Register a started run's interrupt until `done` settles. */
  track(runId: string, interrupt: () => Promise<boolean>, done: Promise<unknown>): void;
  /** Stop taking runs (SIGTERM). */
  close(): void;
  /**
   * Interrupt every tracked run, waiting at most `budgetMs` for the writes. Answers how many runs
   * were marked interrupted (and how many were still being marked when the budget ran out).
   */
  interruptAll(budgetMs: number): Promise<{ interrupted: number; pending: number }>;
}

export function createExtractionSlots(limit: number, now: () => number = Date.now): ExtractionSlots {
  let held = 0;
  let aloneHeld = false;
  let reservedUntil = 0;
  let isClosed = false;
  const inFlight = new Map<string, () => Promise<boolean>>();
  return {
    limit,
    active: () => held,
    closed: () => isClosed,
    tryAcquire(opts = {}) {
      if (isClosed || aloneHeld) return null;
      if (opts.alone) {
        if (held > 0) {
          reservedUntil = now() + ALONE_RESERVE_MS;
          return null;
        }
        aloneHeld = true;
        reservedUntil = 0;
      } else if (held >= limit || now() < reservedUntil) {
        return null;
      }
      held++;
      const wasAlone = opts.alone === true;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        held--;
        if (wasAlone) aloneHeld = false;
      };
    },
    track(runId, interrupt, done) {
      inFlight.set(runId, interrupt);
      void done.finally(() => inFlight.delete(runId)).catch(() => {});
    },
    close() {
      isClosed = true;
    },
    async interruptAll(budgetMs) {
      isClosed = true;
      let interrupted = 0;
      let settled = 0;
      const all = [...inFlight.values()].map((interrupt) =>
        interrupt()
          .then((marked) => {
            if (marked) interrupted++;
          })
          .catch(() => {})
          .finally(() => {
            settled++;
          }),
      );
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all(all),
        new Promise<void>((r) => {
          timer = setTimeout(r, Math.max(0, budgetMs));
        }),
      ]);
      if (timer) clearTimeout(timer);
      return { interrupted, pending: all.length - settled };
    },
  };
}
