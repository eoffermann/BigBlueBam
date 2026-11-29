// `asker_user_id` on detail-bearing reads (spec 2.8, 5.4; #217): when an agent reads for a person,
// the answer is the INTERSECTION of what the bearer and the asker may see. It narrows, never
// widens (the bursar-tools.ts rule). A malformed value is refused rather than ignored, so a typo
// never silently returns the bearer's wider view.

import { preflightManyWith } from '@bigbluebam/shared/visibility-client';
import type { EngineLog } from '../engine/context.js';
import type { Viewer } from '../services/types.js';
import { UnavailableError } from './errors.js';
import { accessTypeOf } from './ref-labels.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function askerUserIdOf(query: unknown): string | 'invalid' | null {
  const raw = (query as { asker_user_id?: unknown } | undefined)?.asker_user_id;
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !UUID.test(raw)) return 'invalid';
  return raw.toLowerCase();
}

/**
 * can_access(asker, entity_type, entity_id), as bastion-api calls it. The optional onDegraded is
 * called when the false it returns is not a real answer (timeout, transport error, no secret),
 * so readersMayMany can tell a refusal from no answer (#438). A check may ignore it; a throw is
 * treated the same way.
 */
export type ReaderCanAccess = (askerUserId: string, entityType: string, entityId: string, onDegraded?: () => void) => Promise<boolean>;

/**
 * The ONE place a cited record's visibility is decided for a reader (#414): can_access for the
 * viewer and, when an agent reads for a person (viewer.asker_id), for the asker too. Every
 * citation and population-name filter goes through here (one ref) or readersMayMany (more than
 * one, #427), so asker narrowing cannot be wired into one read and forgotten in the next. Never
 * call this in a loop: scripts/lib/bastion-citation-batch.test.mjs fails on that. Fail closed:
 * an error from either check is a refusal.
 */
export async function readersMay(canAccess: ReaderCanAccess, viewer: Viewer, accessType: string, entityId: string): Promise<boolean> {
  if (!(await canAccess(viewer.id, accessType, entityId).catch(() => false))) return false;
  if (!viewer.asker_id || viewer.asker_id === viewer.id) return true;
  return canAccess(viewer.asker_id, accessType, entityId).catch(() => false);
}

/** The aggregate ceiling for resolving every citation on one list read (#423). */
export const CITATION_BATCH_DEADLINE_MS = 15_000;

export interface CitationBatchOptions {
  /** Aggregate ceiling for the whole read; defaults to CITATION_BATCH_DEADLINE_MS. */
  batchDeadlineMs?: number;
  /**
   * Absolute deadline (epoch ms), set when one read resolves visibility in more than one pass
   * (citations, then population names) so every pass shares ONE ceiling (#427). Wins over
   * batchDeadlineMs.
   */
  deadlineAt?: number;
  /** Where a degraded deny (timeout, deadline hit) is reported. */
  log?: EngineLog;
  /**
   * Verdicts carried across several passes for the same readers (an engine slice drafting one
   * row at a time, #427). Keyed per access type and id. A confirmed verdict is reused without
   * asking again; a refusal is cached only from a pass that completed cleanly, so a ref left
   * unresolved at a deadline is asked again next time rather than hidden for the whole slice.
   */
  cache?: Map<string, boolean>;
}

/** The absolute deadline for one read: the caller's shared one, or a fresh one from now. */
export function citationDeadlineAt(opts: CitationBatchOptions = {}): number {
  return opts.deadlineAt ?? Date.now() + (opts.batchDeadlineMs ?? CITATION_BATCH_DEADLINE_MS);
}

/** A citation as stored on a Bastion row: the raw ref type (e.g. `api_key`) and its id. */
export interface CitationRef {
  entity_type: string;
  entity_id: string;
}

const verdictKey = (accessType: string, id: string) => `${accessType}\u0000${id}`;

/**
 * readersMay for a whole page of rows at once (#423). Every distinct citation across all rows is
 * mapped through accessTypeOf, grouped by type and resolved with the shared preflightManyWith
 * (dedupe, bounded fan-out) for the viewer and then, for what the viewer may see, for the asker:
 * the intersection, as readersMay. One aggregate deadline covers every call, so a slow or hung
 * can_access costs the read at most that long instead of one timeout per row.
 *
 * Fail closed: the returned predicate is true only for a ref both readers were confirmed to see.
 * A ref with no visibility type, a refusal, an error, or anything unresolved at the deadline is
 * false.
 *
 * The predicate also carries `degraded` (#438): true when a deadline, an error or a check with
 * no real answer left any ref unresolved, so a false may mean "not answered" rather than
 * "refused". Reads use the predicate as it is (hidden, counted). A write path must not persist a
 * degraded verdict: it refuses (503) or leaves the row to be retried.
 */
export async function readersMayMany(
  canAccess: ReaderCanAccess,
  viewer: Pick<Viewer, 'id' | 'asker_id'>,
  refs: Iterable<CitationRef>,
  opts: CitationBatchOptions = {},
): Promise<CitationVerdict> {
  const cache = opts.cache;
  const allowed = new Set<string>();
  let degraded = false;
  const byType = new Map<string, Set<string>>();
  for (const r of refs) {
    const type = accessTypeOf(r.entity_type);
    if (!type || !r.entity_id) continue;
    const cached = cache?.get(verdictKey(type, r.entity_id));
    if (cached !== undefined) {
      if (cached) allowed.add(verdictKey(type, r.entity_id));
      continue;
    }
    const ids = byType.get(type) ?? new Set<string>();
    ids.add(r.entity_id);
    byType.set(type, ids);
  }
  if (byType.size > 0) {
    let unanswered = 0;
    const batch = {
      deadlineAt: citationDeadlineAt(opts),
      onDegraded: (info: { reason: string; entityType: string; detail?: string }) => {
        degraded = true;
        opts.log?.warn({ ...info, viewer_id: viewer.id }, 'citation can_access degraded; unconfirmed citations hidden');
      },
    };
    // A check that reports its own false as degraded (the runtime preflight on a timeout or
    // transport error) marks the pass degraded too; one log line for the pass, not one per id.
    const check = (asker: string, type: string, id: string) =>
      canAccess(asker, type, id, () => {
        degraded = true;
        unanswered += 1;
      });
    const asker = viewer.asker_id && viewer.asker_id !== viewer.id ? viewer.asker_id : null;
    for (const [type, ids] of byType) {
      let ok = await preflightManyWith(check, viewer.id, type, [...ids], batch);
      if (asker && ok.size > 0) ok = await preflightManyWith(check, asker, type, [...ok], batch);
      for (const id of ok) allowed.add(verdictKey(type, id));
    }
    if (unanswered > 0) {
      opts.log?.warn({ unanswered, viewer_id: viewer.id }, 'citation can_access degraded; unconfirmed citations hidden');
    }
    if (cache) {
      for (const [type, ids] of byType) {
        for (const id of ids) {
          const k = verdictKey(type, id);
          if (allowed.has(k)) cache.set(k, true);
          else if (!degraded) cache.set(k, false);
        }
      }
    }
  }
  const may = (ref: CitationRef) => {
    const type = accessTypeOf(ref.entity_type);
    return !!type && allowed.has(verdictKey(type, ref.entity_id));
  };
  return Object.assign(may, { degraded });
}

/** readersMayMany's answer: the fail-closed predicate, and whether any ref went unanswered (#438). */
export type CitationVerdict = ((ref: CitationRef) => boolean) & { readonly degraded: boolean };

/** The verdict for a pass with nothing to ask: nothing visible, nothing unanswered. */
export const NO_CITATIONS: CitationVerdict = Object.assign(() => false, { degraded: false });

/**
 * Thrown by a write path that would otherwise persist a degraded verdict (#438): the routes'
 * error handler answers 503 with a retryable code, and nothing was written.
 */
export function assertNotDegraded(verdict: { degraded: boolean }, message = 'Bastion could not confirm who may see the cited evidence right now. Try again in a minute.'): void {
  if (verdict.degraded) throw new UnavailableError(message, 'CITATIONS_UNCONFIRMED');
}
