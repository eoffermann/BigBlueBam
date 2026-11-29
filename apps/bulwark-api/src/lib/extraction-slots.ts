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
//
// #471: the reservation follows the job, not the replica. bulwark-api runs several replicas behind
// a load balancer and the worker's retries land on any of them, so a reservation kept in one
// process was renewed only when a retry happened to come back to it: replicas refilled, the
// confined contract starved for days, and each touched replica refused ordinary work meanwhile. The
// reservation now lives in Redis (one key, PX TTL, SET NX: the same primitive the suite uses for
// cooldowns), so every replica refuses ordinary starts while it exists, they all drain, and the
// first replica found idle admits the confined run and clears the key. One contract holds it at a
// time; another confined contract is still admitted by any idle replica. If Redis cannot be
// reached, a replica falls back to its own reservation (the pre-#471 behavior) and says so.

/** How long a refused alone start holds ordinary starts off (renewed by each retry). */
export const ALONE_RESERVE_MS = 2 * 60_000;
/** A confined contract waiting longer than this for an idle replica is logged once per process (#471). */
export const ALONE_WAIT_WARN_MS = 15 * 60_000;
/** The Redis key holding the fleet-wide alone reservation: `<contract id>|<first reserved at ms>`. */
export const ALONE_RESERVATION_KEY = 'bulwark:extract:alone_reserved';

export interface AloneReservation {
  contractId: string;
  /** When this contract's current wait began (kept across renewals), epoch ms. */
  since: number;
}

/** Where the alone reservation lives, shared by every replica (#471). */
export interface AloneReservationStore {
  /** Reserve for `contractId`, or renew its own reservation. Answers the reservation now held. */
  reserve(contractId: string, ttlMs: number, now: number): Promise<AloneReservation>;
  /** The reservation held now, or null. */
  current(): Promise<AloneReservation | null>;
  /** Drop the reservation if `contractId` holds it. */
  release(contractId: string): Promise<void>;
}

/** The ioredis calls the Redis store uses (structural, so this file stays dependency-free). */
export interface AloneReservationRedis {
  set(key: string, value: string, px: 'PX', ttlMs: number, nx: 'NX'): Promise<string | null>;
  get(key: string): Promise<string | null>;
  pexpire(key: string, ttlMs: number): Promise<number>;
  del(key: string): Promise<number>;
}

function parseReservation(raw: string | null): AloneReservation | null {
  if (!raw) return null;
  const bar = raw.lastIndexOf('|');
  const since = Number(raw.slice(bar + 1));
  if (bar <= 0 || !Number.isFinite(since)) return null;
  return { contractId: raw.slice(0, bar), since };
}

/**
 * The fleet-wide reservation over Redis (#471). Plain SET NX PX / GET / PEXPIRE / DEL: a key that
 * expires between two calls only means the next retry reserves afresh, so no script is needed.
 */
export function redisAloneReservationStore(redis: AloneReservationRedis, key = ALONE_RESERVATION_KEY): AloneReservationStore {
  return {
    async reserve(contractId, ttlMs, now) {
      const mine = `${contractId}|${now}`;
      if ((await redis.set(key, mine, 'PX', ttlMs, 'NX')) === 'OK') return { contractId, since: now };
      const held = parseReservation(await redis.get(key));
      if (!held) {
        await redis.set(key, mine, 'PX', ttlMs, 'NX');
        return parseReservation(await redis.get(key)) ?? { contractId, since: now };
      }
      if (held.contractId === contractId) await redis.pexpire(key, ttlMs);
      return held;
    },
    async current() {
      return parseReservation(await redis.get(key));
    },
    async release(contractId) {
      const held = parseReservation(await redis.get(key));
      if (held?.contractId === contractId) await redis.del(key);
    },
  };
}

/** An in-process store with the Redis store's semantics, for tests and single-process use. */
export function memoryAloneReservationStore(clock: () => number = Date.now): AloneReservationStore {
  let held: (AloneReservation & { until: number }) | null = null;
  const live = (now: number) => (held && held.until > now ? held : null);
  return {
    async reserve(contractId, ttlMs, now) {
      let h = live(now);
      if (!h) {
        h = { contractId, since: now, until: now + ttlMs };
        held = h;
      } else if (h.contractId === contractId) {
        h.until = now + ttlMs;
      }
      return { contractId: h.contractId, since: h.since };
    },
    async current() {
      const h = live(clock());
      return h ? { contractId: h.contractId, since: h.since } : null;
    },
    async release(contractId) {
      if (held?.contractId === contractId) held = null;
    },
  };
}

export interface ExtractionSlotsOptions {
  now?: () => number;
  /** The shared alone reservation (#471). Without one the reservation is this process's own. */
  reservations?: AloneReservationStore;
  /** A confined contract has waited past ALONE_WAIT_WARN_MS for an idle replica (once per contract). */
  onAloneWaiting?: (contractId: string, waitedMs: number) => void;
  /** The shared store failed; this process used its own reservation for the call. */
  onStoreError?: (err: unknown) => void;
}

export interface AcquireOptions {
  /** The run must have the process to itself (#463). */
  alone?: boolean;
  /** The contract starting; names the fleet-wide reservation of an alone start (#471). */
  contractId?: string;
}

export interface ExtractionSlots {
  readonly limit: number;
  /** Runs holding a slot now. */
  active(): number;
  /**
   * Take a slot, or null when none is free (or the process is closing, or the fleet is reserved for
   * a run that must start alone). The returned release is idempotent.
   */
  tryAcquire(opts?: AcquireOptions): Promise<(() => void) | null>;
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

export function createExtractionSlots(limit: number, options: ExtractionSlotsOptions | (() => number) = {}): ExtractionSlots {
  const o: ExtractionSlotsOptions = typeof options === 'function' ? { now: options } : options;
  const now = o.now ?? Date.now;
  const store = o.reservations ?? null;
  let held = 0;
  let aloneHeld = false;
  // This process's own reservation: the only one without a shared store, the fallback when it fails.
  let localReservedUntil = 0;
  let isClosed = false;
  const inFlight = new Map<string, () => Promise<boolean>>();
  const warnedWaiting = new Set<string>();

  const take = (alone: boolean): (() => void) => {
    held++;
    if (alone) aloneHeld = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      held--;
      if (alone) aloneHeld = false;
    };
  };

  /** Reserve the fleet (or, failing that, this process) for a refused alone start. */
  async function reserve(contractId: string | undefined): Promise<void> {
    const t = now();
    if (store && contractId) {
      try {
        const r = await store.reserve(contractId, ALONE_RESERVE_MS, t);
        if (r.contractId === contractId && t - r.since >= ALONE_WAIT_WARN_MS && !warnedWaiting.has(contractId)) {
          warnedWaiting.add(contractId);
          o.onAloneWaiting?.(contractId, t - r.since);
        }
        return;
      } catch (err) {
        o.onStoreError?.(err);
      }
    }
    localReservedUntil = t + ALONE_RESERVE_MS;
  }

  /** Whether ordinary starts are held off for a confined run anywhere in the fleet. */
  async function reserved(): Promise<boolean> {
    if (now() < localReservedUntil) return true;
    if (!store) return false;
    try {
      return (await store.current()) !== null;
    } catch (err) {
      o.onStoreError?.(err);
      return false;
    }
  }

  return {
    limit,
    active: () => held,
    closed: () => isClosed,
    async tryAcquire(opts = {}) {
      if (isClosed || aloneHeld) return null;
      if (opts.alone) {
        if (held > 0) {
          await reserve(opts.contractId);
          return null;
        }
        // Idle: admit it now (state set before any await, so no ordinary start slips in), then
        // clear the reservation it held so the rest of the fleet resumes ordinary work.
        const release = take(true);
        localReservedUntil = 0;
        if (opts.contractId) {
          warnedWaiting.delete(opts.contractId);
          if (store) {
            try {
              await store.release(opts.contractId);
            } catch (err) {
              o.onStoreError?.(err);
            }
          }
        }
        return release;
      }
      if (held >= limit) return null;
      if (await reserved()) return null;
      // Re-check after the await: another start may have taken the last slot or started alone.
      if (isClosed || aloneHeld || held >= limit) return null;
      return take(false);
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
