/**
 * Bounded deferral for sweeps that leave a row pending when storage fails (#482).
 *
 * Since #469 an outage is not a verdict: bin-av-scan and blank-file-process leave the row pending
 * for a later sweep. Unbounded, that hid a misconfigured worker forever and let a handful of
 * objects that never read (a 403 prefix policy, a key the client rejects) sit at the head of an
 * oldest-first pick and starve every newer upload. Each deferral now counts on the row and pushes
 * its next attempt out on a backoff; sweeps pick rows whose time has come, fewest deferrals first;
 * and at STORAGE_DEFER_CAP the row gets its terminal verdict with a system_errors row.
 *
 * The cap is meant for one object that cannot be read, not for storage being down for every row
 * (#485): an overnight outage or a rotated secret used to fail every pending Bin upload and Blank
 * submission for good. So a failed read is charged against a row only when storage demonstrably
 * answered during that sweep (another row read, or the probe in storageAnswers succeeded). When
 * it did not, the row waits STORAGE_OUTAGE_RETRY_MS uncharged and the sweep records a throttled
 * outage row. Rows that did reach the cap are checked again every STORAGE_RECOVERY_CHECK_MS and go
 * back to pending once their objects answer, so a cap reached during an outage heals by itself.
 * The check does the same kind of read the sweep needs (#490), and a row goes back at most
 * STORAGE_RECOVERY_CAP times, so an object that answers the check but never the real read cannot
 * cycle between the cap and pending forever.
 */

/** Failed reads before a row gets its terminal verdict: 11 deferrals waiting 1, 2, 4, 8, 16, 32
 *  minutes and then an hour each, so storage must stay unreadable for about 6 hours. */
export const STORAGE_DEFER_CAP = 12;
/** Backoff ceiling between attempts on one row. */
const MAX_DEFER_DELAY_MS = 60 * 60_000;
/** One summary system_errors row per sweep and code at most this often, so an outage is visible
 *  on the System Console without a row every minute. Passed as `throttleMs` to recordSystemError
 *  (utils/record-error.ts, the worker's one system_errors writer, #483). */
export const SWEEP_ERROR_THROTTLE_MS = 60 * 60_000;

export type DeferralOutcome =
  | { kind: 'defer'; attempts: number; nextAttemptAt: Date }
  | { kind: 'exhausted'; attempts: number };

/**
 * What happens to a row whose storage read failed, given the deferrals it already has: wait
 * 1, 2, 4, ... minutes (at most an hour) before the next try, or give up at the cap.
 */
export function storageDeferral(previousAttempts: number, now: Date = new Date()): DeferralOutcome {
  const attempts = Math.max(0, Math.floor(previousAttempts)) + 1;
  if (attempts >= STORAGE_DEFER_CAP) return { kind: 'exhausted', attempts };
  const delay = Math.min(MAX_DEFER_DELAY_MS, 60_000 * 2 ** (attempts - 1));
  return { kind: 'defer', attempts, nextAttemptAt: new Date(now.getTime() + delay) };
}

/** While storage is down for the whole sweep, a row waits this long and is charged no attempt. */
export const STORAGE_OUTAGE_RETRY_MS = 5 * 60_000;
/** A row that reached the cap is checked this often for whether its objects read again. */
export const STORAGE_RECOVERY_CHECK_MS = 60 * 60_000;
/** Capped rows checked for recovery per sweep, so a backlog cannot make one sweep slow. */
export const STORAGE_RECOVERY_BATCH = 10;
/** Times one row may go from the cap back to pending (#490). The recovery check can pass for an
 *  object whose real read keeps failing (a degraded erasure set, an archived S3 object), and each
 *  round costs STORAGE_DEFER_CAP more reads and about 7 hours; after this many rounds the row keeps
 *  its terminal verdict until new bytes are uploaded. */
export const STORAGE_RECOVERY_CAP = 3;
/** The per-row cap verdict (AV_STORAGE_RETRIES_EXHAUSTED, BLANK_STORAGE_RETRIES_EXHAUSTED) is
 *  recorded at most once per row in this window (#490), keyed on the row's id in the payload, so a
 *  row that is recovered and capped again does not add a console row every cycle. */
export const STORAGE_CAP_ERROR_THROTTLE_MS = 24 * 60 * 60_000;
/** A key no upload uses. A stat of it answers "not found" when storage is up, and throws when
 *  storage is unreachable, refuses the credentials, or does not answer within the worker storage
 *  helpers' timeout (WORKER_STORAGE_TIMEOUT_MS in utils/storage.ts, #491). */
export const STORAGE_PROBE_KEY = '__bbb_storage_probe__/health';

/** Storage reads in a row that fail before a sweep asks the probe whether storage is down at all
 *  (#491, the FRAME_FAILURE_BREAKER pattern from #486). Each read can take the full storage
 *  timeout, so without it a black-holed endpoint cost every row in the batch that timeout. */
export const SWEEP_STORAGE_BREAKER = 3;
/** A sweep stops taking new rows after this long (#491); rows it did not reach wait for the next
 *  sweep untouched, so slow storage cannot keep one sweep, and its queue slot, busy for long. */
export const SWEEP_TIME_BUDGET_MS = 5 * 60_000;

/** Milliseconds since an arbitrary epoch. Date.now in production; a test passes a fake (#495). */
export type SweepClock = () => number;

/**
 * A sweep's time budget (#491), read through an injectable clock so a test decides exactly when the
 * budget is spent instead of spying on Date.now, which raced the sweep's own start time under load
 * (#495). The start is taken from the same clock, at construction.
 */
export class SweepBudget {
  readonly started: number;

  constructor(
    private readonly now: SweepClock = Date.now,
    private readonly budgetMs: number = SWEEP_TIME_BUDGET_MS,
  ) {
    this.started = now();
  }

  /** Milliseconds since the sweep started, for log lines. */
  elapsed(): number {
    return this.now() - this.started;
  }

  /** Whether the sweep is out of time and must take no new row. */
  spent(): boolean {
    return this.elapsed() > this.budgetMs;
  }
}

/**
 * Counts a sweep's failed storage reads in a row (#491). Every SWEEP_STORAGE_BREAKER failures in a
 * row it asks the probe whether storage answers at all: when it does not, the sweep stops, since
 * every further read would only wait out the same timeout; when it does, the failures are the
 * rows' own and the sweep goes on. `storageAnswered` is the latest probe result (undefined before
 * the first), which the sweep's charge decision uses in place of a second probe.
 */
export class StorageBreaker {
  private inARow = 0;
  storageAnswered: boolean | undefined;

  constructor(
    private readonly probe: () => Promise<unknown>,
    private readonly after: number = SWEEP_STORAGE_BREAKER,
  ) {}

  succeeded(): void {
    this.inARow = 0;
  }

  /** Count one failed read. Resolves true when storage is down and the sweep should stop. */
  async failed(): Promise<boolean> {
    this.inARow += 1;
    if (this.inARow < this.after) return false;
    this.inARow = 0;
    return !(await this.probeNow());
  }

  /** Probe storage now and remember the answer. */
  async probeNow(): Promise<boolean> {
    this.storageAnswered = await storageAnswers(this.probe);
    return this.storageAnswered;
  }
}

/**
 * Whether storage answers at all: true when `probe` (a stat of STORAGE_PROBE_KEY) returns,
 * whatever it returns; false when it throws, including when storage is not configured.
 */
export async function storageAnswers(probe: () => Promise<unknown>): Promise<boolean> {
  try {
    await probe();
    return true;
  } catch {
    return false;
  }
}
