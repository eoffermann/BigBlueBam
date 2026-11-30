/**
 * Put a BullMQ job back in the delayed set without spending an attempt (#504).
 *
 * A job that cannot proceed yet for a reason that is not a failure (Bulwark's extraction cap,
 * #450/#464; a Burn SOW still waiting for its virus scan, #500; a Bastion packet another attempt
 * holds, #326) moves itself to delayed and throws DelayedError: BullMQ counts no attempt, holds no
 * worker slot, and the caller writes no system_errors row. Each of those used to hand-write the
 * same bookkeeping, and the copies were where the bugs were (#464: a counter that was never reset
 * made every later retry burn instantly). This is the one copy.
 *
 * Two budgets:
 *  - a time window (`sinceKey` + `windowMs`): deferral is bounded by the time since the current
 *    stretch of waiting began, not by a lifetime count. When the window is spent both keys are
 *    cleared, so after the caller's ordinary throw (one attempt, BullMQ backoff) the next attempt
 *    starts a fresh stretch.
 *  - a count (`maxDeferrals`): at most that many deferrals over the job's life; nothing is cleared.
 *
 * Never call moveToDelayed or construct DelayedError anywhere else:
 * scripts/lib/job-queue-single-source.test.mjs fails on a copy.
 */
import { DelayedError, type Job } from 'bullmq';

/** The part of a BullMQ job a deferral touches. `moveToDelayed` is optional so tests can omit it. */
export type DeferrableJob<D> = Pick<Job<D>, 'data' | 'updateData'> & Partial<Pick<Job<D>, 'moveToDelayed'>>;

export interface DeferralOptions<D> {
  /** job.data key counting the deferrals (in the current stretch when `sinceKey` is set). */
  countKey: keyof D & string;
  /** job.data key holding when (epoch ms) the current stretch of waiting began. Requires windowMs. */
  sinceKey?: keyof D & string;
  /** How long one stretch may last, measured from data[sinceKey]. */
  windowMs?: number;
  /** At most this many deferrals in all (a count budget, for a job with no sinceKey). */
  maxDeferrals?: number;
  /** How long to wait before the job runs again: a fixed delay, or one sized from the deferrals so far. */
  delayMs: number | ((deferrals: number) => number);
  /**
   * Defer only when the worker passed the job's lock token (default true). Without one a job that
   * cannot defer falls back to its caller's own path (an in-process wait, or an ordinary retry).
   */
  requireToken?: boolean;
  /**
   * Also end the stretch when the job cannot defer at all (default false). Set it when the caller
   * then throws an ordinary error (one attempt spent), so the next attempt waits afresh; leave it
   * off when the caller waits in-process instead and the stretch is still running.
   */
  endStretchWhenCannotDefer?: boolean;
  /** Called just before the job is put back, for the caller's progress log line. */
  onDefer?: (info: { deferral: number; waitingMs: number; delayMs: number }) => void;
  /** Clock, injectable for tests. */
  now?: () => number;
}

/** Why the job was NOT deferred. A deferral itself never returns: it throws DelayedError. */
export type DeferralOutcome =
  | { kind: 'cannot_defer'; deferrals: number; waitingMs: number }
  | { kind: 'budget_spent'; deferrals: number; waitingMs: number };

function numberAt<D>(data: D, key: (keyof D & string) | undefined): number | undefined {
  if (!key) return undefined;
  const v = (data as Record<string, unknown>)[key];
  return typeof v === 'number' ? v : undefined;
}

/**
 * Defer the job (throws DelayedError) when it can and its budget allows. Otherwise returns why
 * not, after clearing the stretch keys of a time-windowed deferral, and the caller goes on: it
 * throws an ordinary error (one attempt spent), waits in-process, or gives up.
 */
export async function deferJob<D>(job: DeferrableJob<D>, token: string | undefined, opts: DeferralOptions<D>): Promise<DeferralOutcome> {
  const now = (opts.now ?? Date.now)();
  const deferrals = numberAt(job.data, opts.countKey) ?? 0;
  const since = opts.sinceKey ? (numberAt(job.data, opts.sinceKey) ?? now) : now;
  const waitingMs = now - since;

  const canDefer = typeof job.moveToDelayed === 'function' && (opts.requireToken === false || Boolean(token));
  const windowSpent = opts.sinceKey !== undefined && opts.windowMs !== undefined && waitingMs >= opts.windowMs;
  const countSpent = opts.maxDeferrals !== undefined && deferrals >= opts.maxDeferrals;

  if (canDefer && !windowSpent && !countSpent) {
    const delayMs = typeof opts.delayMs === 'function' ? opts.delayMs(deferrals) : opts.delayMs;
    opts.onDefer?.({ deferral: deferrals + 1, waitingMs, delayMs });
    const next: Record<string, unknown> = { ...(job.data as Record<string, unknown>), [opts.countKey]: deferrals + 1 };
    if (opts.sinceKey) next[opts.sinceKey] = since;
    await job.updateData(next as D);
    await job.moveToDelayed?.(now + delayMs, token);
    throw new DelayedError();
  }

  // End this stretch: the next attempt waits afresh (#464). Only a time-windowed deferral has
  // stretches; a count budget is for the job's whole life.
  const kind = canDefer ? 'budget_spent' : 'cannot_defer';
  if (opts.sinceKey && (kind === 'budget_spent' || opts.endStretchWhenCannotDefer)) {
    await endDeferralStretch(job, opts.countKey, opts.sinceKey);
  }
  return { kind, deferrals, waitingMs };
}

/** Clear a stretch's keys from job.data, when either is set. */
async function endDeferralStretch<D>(job: DeferrableJob<D>, countKey: string, sinceKey: string): Promise<void> {
  const data = job.data as Record<string, unknown>;
  if (data[sinceKey] === undefined && data[countKey] === undefined) return;
  const { [countKey]: _count, [sinceKey]: _since, ...rest } = data;
  await job.updateData(rest as D);
}
