// Per-viewer visibility preflight client (AGENTIC_TODO §11).
//
// Every satellite service that serves cross-app data to a human asker MUST confirm the
// asker can actually see each cited source record before it renders or cites that record.
// The authoritative rules live in ONE place, apps/api/src/services/visibility.service.ts,
// behind the internal POST /internal/visibility/can-access route (service-secret auth).
// This module is the canonical CLIENT for that route.
//
// It was previously copy-pasted into basis-api, braid-api, and bulwark-api (three
// near-identical files that had already drifted apart in shape). Consolidated here for the
// same reason packages/storage consolidated the triplicated MinIO clients: a security
// primitive that is fail-closed in three separate copies is a primitive that will
// eventually be fail-OPEN in one of them. Do NOT re-fork this file into an app.
//
// SERVER-ONLY. This reads INTERNAL_SERVICE_SECRET from the process environment, so it must
// never reach a browser bundle. Exactly like bulwark-arm-key.ts, it is shipped as its own
// tsup entry + package.json subpath export and is deliberately NOT re-exported from
// src/index.ts, because a barrel re-export would drag it into every SPA build.
//
// ── FAIL-CLOSED CONTRACT (do not weaken) ────────────────────────────────────
// The ONLY result that grants access is an explicit `{"allowed": true}` in a 2xx response
// body. Every other outcome is a deny:
//   - missing / empty INTERNAL_SERVICE_SECRET (cannot authenticate, so cannot verify)
//   - non-2xx status (including 401/403/404/5xx)
//   - request timeout / abort
//   - transport error, unreachable upstream, or malformed JSON body
//   - a body whose `allowed` is anything other than boolean `true`
// A deny must never leak as an allow. Any future change here is a suite-wide security
// change: it silently re-grades visibility for basis, braid, bulwark, and every later
// consumer at once.

const DEFAULT_UPSTREAM_TIMEOUT_MS = 4000;

// Aggregate ceiling for a batched preflight. Without this, a slow upstream multiplies the
// per-call timeout by the number of batches: 200 ids at PREFLIGHT_CONCURRENCY 8 is 25
// sequential batches, so a hung upstream costs 25 x 4s = 100s on a request path. Once the
// deadline passes, remaining ids are simply never confirmed, which is the fail-closed
// outcome already (unconfirmed means absent from the result set).
const DEFAULT_BATCH_DEADLINE_MS = 15000;
/** A batch with less time than this left before the deadline is not started (#492). */
const MIN_USEFUL_BATCH_MS = 5;

// Matches the identical `BBB_API_INTERNAL_URL` default in every consuming app's env.ts, so
// consolidating here is behaviour-preserving.
const DEFAULT_API_INTERNAL_URL = 'http://api:4000';

// Bounded fan-out: a large member list or decomposition must not stampede the preflight
// endpoint. Shared by preflightMany and by app-side wrappers built on it.
export const PREFLIGHT_CONCURRENCY = 8;

/**
 * Why a preflight denied. `denied` is the upstream's real answer; every other value is a
 * DEGRADED deny, meaning the client could not obtain an answer and failed closed.
 *
 * The boolean contract is unchanged - degraded still denies - but callers and operators
 * need to tell "the asker may not see this" apart from "can_access is down and every asker
 * now sees nothing". Without a signal, a visibility outage looks exactly like a correct
 * mass-deny and can run for days.
 */
export type VisibilityDenyReason =
  | 'denied'
  | 'no_secret'
  | 'http_error'
  | 'timeout'
  | 'transport_error'
  | 'malformed_body';

export interface VisibilityClientConfig {
  /** Base URL of the Bam API, e.g. http://api:4000. Trailing slashes are trimmed. */
  apiInternalUrl?: string;
  /** Shared internal-service secret. Absent or empty means fail closed. */
  internalServiceSecret?: string;
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number;
  /** Aggregate ceiling for a batched preflight, in milliseconds. */
  batchDeadlineMs?: number;
  /**
   * Called when a deny was DEGRADED rather than a real upstream answer. Never called for
   * `denied`. Wire this to the service logger so an outage is visible; it must not throw.
   */
  onDegraded?: (info: { reason: VisibilityDenyReason; entityType: string; detail?: string }) => void;
}

function reportDegraded(
  config: VisibilityClientConfig | undefined,
  reason: VisibilityDenyReason,
  entityType: string,
  detail?: string,
) {
  if (!config?.onDegraded) return;
  try {
    config.onDegraded({ reason, entityType, detail });
  } catch {
    // An observability hook must never turn a deny into a throw.
  }
}

/**
 * Resolve effective config from an explicit override, falling back to the process
 * environment. Read at call time (not module load) so a test can set process.env and so
 * `dotenv/config` at the service entrypoint is always already applied.
 */
function resolveConfig(config?: VisibilityClientConfig) {
  return {
    apiInternalUrl:
      config?.apiInternalUrl ?? process.env.BBB_API_INTERNAL_URL ?? DEFAULT_API_INTERNAL_URL,
    internalServiceSecret: config?.internalServiceSecret ?? process.env.INTERNAL_SERVICE_SECRET,
    timeoutMs: config?.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
  };
}

/**
 * Ask the Bam API whether `askerUserId` may see `(entityType, entityId)`.
 *
 * Returns true ONLY on an explicit allow. See the fail-closed contract above: every other
 * outcome, including transport failure and a missing secret, returns false.
 */
export async function preflightAccess(
  askerUserId: string,
  entityType: string,
  entityId: string,
  config?: VisibilityClientConfig,
): Promise<boolean> {
  const { apiInternalUrl, internalServiceSecret, timeoutMs } = resolveConfig(config);
  if (!internalServiceSecret) {
    reportDegraded(config, 'no_secret', entityType);
    return false; // no secret -> cannot verify -> fail closed
  }

  const url = `${apiInternalUrl.replace(/\/+$/, '')}/internal/visibility/can-access`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Secret': internalServiceSecret },
      body: JSON.stringify({
        asker_user_id: askerUserId,
        entity_type: entityType,
        entity_id: entityId,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      reportDegraded(config, 'http_error', entityType, `status ${res.status}`);
      return false;
    }
    const json = (await res.json()) as { allowed?: boolean };
    if (json.allowed === true) return true;
    // A well-formed body that says no is the upstream's real answer, not a degradation.
    if (typeof json.allowed === 'boolean') return false;
    reportDegraded(config, 'malformed_body', entityType, 'allowed missing or not a boolean');
    return false;
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    reportDegraded(
      config,
      aborted ? 'timeout' : 'transport_error',
      entityType,
      err instanceof Error ? err.message : undefined,
    );
    return false; // unreachable / aborted / malformed body -> fail closed
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Batched preflight for many ids of a SINGLE entity type. Returns the subset of
 * `entityIds` the asker may see; fail-closed, so anything not explicitly confirmed is
 * simply absent from the result.
 *
 * Ids are de-duplicated and fanned out at PREFLIGHT_CONCURRENCY at a time. Callers that
 * need per-entity-type batching group their ids by type and call this once per group.
 */
export async function preflightMany(
  askerUserId: string,
  entityType: string,
  entityIds: string[],
  config?: VisibilityClientConfig,
): Promise<Set<string>> {
  return preflightManyWith(
    (asker, type, id) => preflightAccess(asker, type, id, config),
    askerUserId,
    entityType,
    entityIds,
    config,
  );
}

/** One can_access check: the shape of preflightAccess without its config argument. */
export type PreflightCheck = (askerUserId: string, entityType: string, entityId: string) => Promise<boolean>;

export interface PreflightBatchOptions {
  /** Aggregate ceiling for this call, in milliseconds. Ignored when `deadlineAt` is set. */
  batchDeadlineMs?: number;
  /**
   * Absolute deadline (epoch ms). Lets a caller that resolves several entity types, or the
   * viewer and then an asker, share ONE aggregate ceiling across all of its calls.
   */
  deadlineAt?: number;
  onDegraded?: VisibilityClientConfig['onDegraded'];
}

/**
 * preflightMany's dedupe, bounded fan-out and aggregate deadline around any per-id check.
 * preflightMany is this with preflightAccess; a service that injects its can_access (so tests
 * can fake it) passes its own check and still gets the same batching rules.
 *
 * The deadline also bounds a batch already in flight: a check that never answers cannot hold
 * the caller past the deadline. Its id is simply not confirmed, which is the fail-closed outcome.
 * A check that throws is a deny. Both are reported through onDegraded, so a caller can tell an
 * unanswered id from a refused one (#438).
 */
export async function preflightManyWith(
  check: PreflightCheck,
  askerUserId: string,
  entityType: string,
  entityIds: string[],
  opts?: PreflightBatchOptions,
): Promise<Set<string>> {
  const visible = new Set<string>();
  const unique = [...new Set(entityIds)];
  const deadlineMs = opts?.batchDeadlineMs ?? DEFAULT_BATCH_DEADLINE_MS;
  const startedAt = Date.now();
  const deadlineAt = opts?.deadlineAt ?? startedAt + deadlineMs;
  const hit = (i: number) =>
    // Aggregate ceiling hit. Everything not yet confirmed stays out of the result set,
    // which is the fail-closed outcome, but say so loudly: a caller silently receiving a
    // truncated visible-set looks identical to the asker genuinely not being allowed.
    reportDegraded(
      opts,
      'timeout',
      entityType,
      `batch deadline hit ${Date.now() - startedAt}ms in, after ${i} of ${unique.length} ids`,
    );

  for (let i = 0; i < unique.length; i += PREFLIGHT_CONCURRENCY) {
    const remaining = deadlineAt - Date.now();
    // #492: never start a batch that cannot finish. A timer can fire a millisecond or so before
    // Date.now() reaches the deadline, so a later call sharing the same deadlineAt (the next
    // entity type in readersMayMany) used to see ~1 ms left and send a whole batch of checks
    // after the deadline had in effect passed. Below MIN_USEFUL_BATCH_MS the deadline counts
    // as hit.
    if (remaining < MIN_USEFUL_BATCH_MS) {
      hit(i);
      break;
    }
    const batch = unique.slice(i, i + PREFLIGHT_CONCURRENCY);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), remaining);
    });
    const results = await Promise.race([
      Promise.all(
        batch.map(async (id) => ({
          id,
          ok: await check(askerUserId, entityType, id).catch((err: unknown) => {
            // A throw is not an answer: deny, and say it was degraded so a caller that must not
            // persist an unanswered verdict (#438) can tell it from a real refusal.
            reportDegraded(opts, 'transport_error', entityType, err instanceof Error ? err.message : 'check threw');
            return false;
          }),
        })),
      ),
      expired,
    ]);
    clearTimeout(timer);
    if (results === null) {
      hit(i);
      break;
    }
    for (const r of results) if (r.ok === true) visible.add(r.id);
  }
  return visible;
}
