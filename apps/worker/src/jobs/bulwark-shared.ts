// Shared HTTP transport for the Bulwark worker jobs (Bulwark spec §9.2). The 7 bulwark-* jobs
// are deliberately THIN: they POST to bulwark-api's internal engine routes so all engine logic
// lives in one place (bulwark-api), mirroring how braid-proposal-reconcile drives braid-api's
// single executor. Guarded by INTERNAL_SERVICE_SECRET; a missing secret fails the call. Reads
// process.env directly (like the braid jobs) so no loadEnv() plumbing is needed per job.
//
// BULWARK_API_INTERNAL_URL is the container-internal base (http://bulwark-api:4021) and the /v1
// PREFIX IS REQUIRED on every path: bulwark-api mounts its internal routes under /v1, so callers
// pass '/v1/internal/<route>' (the burn/bursar convention). A bare '/internal/...' answers 404
// (#424); scripts/lib/worker-internal-routes.test.mjs fails on one.

export function bulwarkInternalUrl(): string {
  return (process.env.BULWARK_API_INTERNAL_URL ?? 'http://bulwark-api:4021').replace(/\/+$/, '');
}

/** A non-2xx answer from bulwark-api, with its status so a caller can tell a 4xx from a 5xx. */
export class BulwarkHttpError extends Error {
  readonly path: string;
  readonly status: number;
  /** The parsed response body (the standard error envelope), when there was one. */
  readonly body: unknown;
  constructor(path: string, status: number, body?: unknown) {
    super(`bulwark ${path} returned ${status}`);
    this.name = 'BulwarkHttpError';
    this.path = path;
    this.status = status;
    this.body = body;
  }
}

/** Thrown when a bulwark-api answer does not match its shared contract (#456). */
export class BulwarkContractError extends Error {
  constructor(what: string, issues: string) {
    super(`bulwark-api ${what} does not match the shared contract (@bigbluebam/shared schemas/bulwark-internal.ts): ${issues}`);
    this.name = 'BulwarkContractError';
  }
}

/**
 * Parse the `data` of a bulwark-api answer against its shared Zod contract (#456, the bastion
 * parseContract pattern). A mismatch (a field renamed or a status added on one side only) throws a
 * BulwarkContractError naming the fields, so it fails loudly in the job log instead of quietly
 * polling forever or treating a new status as "nothing to run".
 */
export function parseBulwarkData<T>(
  schema: {
    safeParse: (
      v: unknown,
    ) => { success: true; data: T } | { success: false; error: { issues: Array<{ path: Array<string | number>; message: string }> } };
  },
  res: BulwarkPostResult,
  what: string,
): T {
  const parsed = schema.safeParse((res.data as { data?: unknown } | undefined)?.data);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
  throw new BulwarkContractError(what, issues);
}

/** details[0] of a bulwark-api error envelope parsed with `schema`, or null when absent or not matching. */
export function parseBulwarkErrorDetail<T>(
  schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false } },
  err: BulwarkHttpError,
): T | null {
  const details = (err.body as { error?: { details?: unknown } } | undefined)?.error?.details;
  const parsed = schema.safeParse(Array.isArray(details) ? details[0] : undefined);
  return parsed.success ? parsed.data : null;
}

export interface BulwarkPostResult {
  ok: boolean;
  status: number;
  data?: unknown;
}

// POST to a bulwark-api internal route with the shared secret and a bounded timeout. Throws on
// transport failure or non-2xx so BullMQ's attempts/backoff retries (the durability model).
export async function postBulwark(
  path: string,
  body: Record<string, unknown>,
  timeoutMs = Number(process.env.UPSTREAM_TIMEOUT_MS ?? 10000),
): Promise<BulwarkPostResult> {
  const secret = process.env.INTERNAL_SERVICE_SECRET;
  if (!secret) throw new Error('INTERNAL_SERVICE_SECRET is empty; cannot call bulwark-api');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${bulwarkInternalUrl()}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Secret': secret },
      signal: controller.signal,
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => undefined);
    if (!res.ok) throw new BulwarkHttpError(path, res.status, data);
    return { ok: true, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}
