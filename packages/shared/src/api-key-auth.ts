/**
 * API key verification rules shared by every service that accepts bbam_
 * API keys (the Bam api and each product api). Each service runs its own
 * database query (its own Drizzle schema copy), then hands the rows to
 * these helpers so the rules live in one place:
 *
 *  - Lookup: a key is found by `key_lookup`, the SHA-256 of the full token,
 *    so every token matches at most one row and costs one Argon2 check.
 *    Keys minted before `key_lookup` existed are found by the old 8-char
 *    `key_prefix` bucket, verified up to API_KEY_LEGACY_VERIFY_MAX rows,
 *    and get their `key_lookup` filled in on first use.
 *  - Usability: an expired key never authenticates, and a rotated key stops
 *    when its rotation grace window ends, whatever its expires_at says.
 *  - Request rules: a 'read' key may only use safe methods (unless the
 *    route opts in), and a project-restricted key is refused wherever the
 *    service cannot confine it to its projects.
 *  - Org: a key acts in the org it was minted for (api_keys.org_id).
 */

/** Length of the legacy lookup prefix (token.slice(0, 8)). Still stored for display. */
export const API_KEY_PREFIX_LENGTH = 8;

/**
 * Most legacy (pre key_lookup) rows verified for one request. Bounds the
 * Argon2 work one request can cause while legacy rows remain.
 */
export const API_KEY_LEGACY_VERIFY_MAX = 8;

/**
 * Most legacy rows fetched per lookup. A token that fails is checked
 * against the next untried rows on its next request (LegacyApiKeyAttempts),
 * so every legacy key within this many rows of its bucket is reachable.
 */
export const API_KEY_LEGACY_FETCH_MAX = 64;

/** Rows to fetch per lookup: the exact row plus the legacy rows. */
export const API_KEY_CANDIDATE_FETCH_LIMIT = API_KEY_LEGACY_FETCH_MAX + 1;

/** Route config flag: a POST/PUT/PATCH/DELETE route that only reads may admit 'read' keys. */
export const READ_SCOPE_ROUTE_FLAG = 'readScopeAllowed';

/** Route config flag: a non-project route that a project-restricted key may still use. */
export const PROJECT_RESTRICTED_ROUTE_FLAG = 'projectRestrictedKeyAllowed';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The 8-char prefix stored in api_keys.key_prefix (display hint and legacy lookup). */
export function apiKeyPrefix(token: string): string {
  return token.slice(0, API_KEY_PREFIX_LENGTH);
}

/** Lowercase hex SHA-256 of the full token, stored in api_keys.key_lookup. */
export async function apiKeyLookupHash(token: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Columns every newly minted key stores: the display/legacy prefix and the lookup hash. */
export async function apiKeyStorageFields(token: string): Promise<{ key_prefix: string; key_lookup: string }> {
  return { key_prefix: apiKeyPrefix(token), key_lookup: await apiKeyLookupHash(token) };
}

export interface ApiKeyFields {
  id: string;
  key_hash: string;
  key_prefix: string;
  key_lookup?: string | null;
  scope?: string | null;
  org_id?: string | null;
  project_ids?: string[] | null;
  expires_at?: Date | string | null;
  rotated_at?: Date | string | null;
  rotation_grace_expires_at?: Date | string | null;
}

function ms(value: Date | string): number {
  return new Date(value).getTime();
}

/**
 * Whether a key may authenticate at `now`. An expired key never does. A
 * rotated key (the predecessor) works only until its rotation grace window
 * ends; the grace window never extends a key past its own expires_at.
 */
export function isApiKeyUsable(key: ApiKeyFields, now: Date = new Date()): boolean {
  const t = now.getTime();
  if (key.expires_at && ms(key.expires_at) <= t) return false;
  if (key.rotated_at) {
    if (!key.rotation_grace_expires_at) return false;
    if (ms(key.rotation_grace_expires_at) <= t) return false;
  }
  return true;
}

/**
 * The predecessor's new expires_at when a key is rotated: the end of the
 * grace window, or its own expires_at if that comes first.
 */
export function rotatedPredecessorExpiry(
  existingExpiresAt: Date | string | null | undefined,
  graceEnd: Date,
): Date {
  if (existingExpiresAt && ms(existingExpiresAt) < graceEnd.getTime()) {
    return new Date(existingExpiresAt);
  }
  return graceEnd;
}

/** True when a key is limited to a set of projects (null or [] means no limit). */
export function isProjectRestrictedKey(key: { project_ids?: string[] | null }): boolean {
  return Array.isArray(key.project_ids) && key.project_ids.length > 0;
}

/** Whether a project-restricted key (or an unrestricted one) may reach `projectId`. */
export function apiKeyAllowsProject(projectIds: string[] | null | undefined, projectId: string): boolean {
  if (!Array.isArray(projectIds) || projectIds.length === 0) return true;
  return projectIds.includes(projectId);
}

/**
 * In-memory record, per token (keyed by its lookup hash), of the legacy key
 * rows the token has already failed to verify against. A row's key_hash
 * never changes, so a failed check stays failed:
 *
 *  - a token that keeps failing (a made-up token, or a runner still sending
 *    a predecessor whose grace window ended) costs at most
 *    API_KEY_LEGACY_VERIFY_MAX Argon2 checks per request, and none once it
 *    has been checked against every legacy row;
 *  - a live legacy key that sorts past the first window is reached on a
 *    later request, instead of never;
 *  - nothing is keyed on the client address, so one failing client (or
 *    every client behind one proxy address) never blocks another token.
 *
 * Entries expire after `ttlMs`; the oldest go first when `maxEntries` is
 * reached. Per process, like the services' in-memory rate-limit store.
 */
export class LegacyApiKeyAttempts {
  private readonly entries = new Map<string, { ids: Set<string>; at: number }>();

  constructor(
    private readonly ttlMs = 15 * 60_000,
    private readonly maxEntries = 5_000,
  ) {}

  /** Legacy key ids this token already failed against. */
  tried(lookup: string, now = Date.now()): ReadonlySet<string> {
    const e = this.entries.get(lookup);
    if (!e) return new Set();
    if (now - e.at >= this.ttlMs) {
      this.entries.delete(lookup);
      return new Set();
    }
    return e.ids;
  }

  record(lookup: string, keyIds: readonly string[], now = Date.now()): void {
    const existing = this.entries.get(lookup);
    const ids = existing && now - existing.at < this.ttlMs ? existing.ids : new Set<string>();
    for (const id of keyIds) ids.add(id);
    // Re-insert so Map order is oldest-first for eviction.
    this.entries.delete(lookup);
    this.entries.set(lookup, { ids, at: now });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  forget(lookup: string): void {
    this.entries.delete(lookup);
  }
}

export interface MatchApiKeyOptions<C> {
  token: string;
  /** apiKeyLookupHash(token), computed once by the caller for its query. */
  lookup: string;
  candidates: readonly C[];
  verify: (hash: string, token: string) => Promise<boolean>;
  now?: Date;
  /** Legacy rows each token already failed against (see LegacyApiKeyAttempts). */
  attempts?: LegacyApiKeyAttempts;
  onVerifyError?: (err: unknown, keyId: string) => void;
}

export interface ApiKeyMatch<C> {
  candidate: C;
  /** True when matched through the legacy prefix bucket (key_lookup still empty). */
  legacy: boolean;
}

type Candidate = { apiKey: ApiKeyFields; user: { is_active: boolean } };

async function safeVerify(
  verify: (hash: string, token: string) => Promise<boolean>,
  hash: string,
  token: string,
  keyId: string,
  onError?: (err: unknown, keyId: string) => void,
): Promise<boolean> {
  try {
    return await verify(hash, token);
  } catch (err) {
    onError?.(err, keyId);
    return false;
  }
}

/**
 * Pick the key row a token authenticates as, or null.
 *
 * A row whose key_lookup equals the token's hash is the only row checked
 * (key_lookup is unique). Otherwise usable legacy rows (no key_lookup, same
 * 8-char prefix) that this token has not already failed against are
 * checked, at most API_KEY_LEGACY_VERIFY_MAX of them per request.
 */
export async function matchApiKey<C extends Candidate>(opts: MatchApiKeyOptions<C>): Promise<ApiKeyMatch<C> | null> {
  const now = opts.now ?? new Date();
  const rows = opts.candidates.filter((c) => c && typeof c === 'object' && c.apiKey);

  const exact = rows.find((c) => c.apiKey.key_lookup === opts.lookup);
  if (exact) {
    const valid = await safeVerify(opts.verify, exact.apiKey.key_hash, opts.token, exact.apiKey.id, opts.onVerifyError);
    if (valid && isApiKeyUsable(exact.apiKey, now) && exact.user.is_active) {
      return { candidate: exact, legacy: false };
    }
    return null;
  }

  const legacyPrefix = apiKeyPrefix(opts.token);
  const tried = opts.attempts?.tried(opts.lookup, now.getTime());
  const legacy = rows
    .filter(
      (c) =>
        !c.apiKey.key_lookup &&
        c.apiKey.key_prefix === legacyPrefix &&
        isApiKeyUsable(c.apiKey, now) &&
        !tried?.has(c.apiKey.id),
    )
    .slice(0, API_KEY_LEGACY_VERIFY_MAX);
  if (legacy.length === 0) return null;

  const failed: string[] = [];
  for (const c of legacy) {
    const valid = await safeVerify(opts.verify, c.apiKey.key_hash, opts.token, c.apiKey.id, opts.onVerifyError);
    if (valid) {
      opts.attempts?.forget(opts.lookup);
      return c.user.is_active ? { candidate: c, legacy: true } : null;
    }
    failed.push(c.apiKey.id);
  }
  opts.attempts?.record(opts.lookup, failed, now.getTime());
  return null;
}

export interface ApiKeyRequestRefusal {
  code: 'API_KEY_READ_ONLY' | 'API_KEY_PROJECT_RESTRICTED';
  message: string;
}

/**
 * Why an authenticated key may not make this request, or null.
 *
 *  - A 'read' key may use GET/HEAD/OPTIONS only, unless the route config
 *    sets `readScopeAllowed: true` (a POST that only reads, like a search).
 *  - A project-restricted key is refused when the service cannot confine
 *    it (`projectRestrictionSupported: false`, the product apis).
 */
export function apiKeyRequestRefusal(
  key: { scope?: string | null; project_ids?: string[] | null },
  request: { method: string; routeConfig?: Record<string, unknown> | null },
  opts: { projectRestrictionSupported: boolean },
): ApiKeyRequestRefusal | null {
  if (key.scope === 'read' && !SAFE_METHODS.has(request.method.toUpperCase())) {
    if (request.routeConfig?.[READ_SCOPE_ROUTE_FLAG] !== true) {
      return {
        code: 'API_KEY_READ_ONLY',
        message: "This API key has 'read' scope and cannot make changes. Use a 'read_write' key.",
      };
    }
  }
  if (!opts.projectRestrictionSupported && isProjectRestrictedKey(key)) {
    return {
      code: 'API_KEY_PROJECT_RESTRICTED',
      message: 'This API key is limited to specific projects and cannot be used with this service.',
    };
  }
  return null;
}

/**
 * The API key scope a request keeps when a SuperUser impersonates another
 * user: the impersonator's own key scope (null on a web session). The
 * target is acted as, but the credential's ceiling stays with the request.
 */
export function impersonatedApiKeyScope(
  impersonator: { api_key_scope?: string | null } | null | undefined,
): string | null {
  return impersonator?.api_key_scope ?? null;
}

/**
 * The org an API key request acts in. A key acts in the org it was minted
 * for; X-Org-Id cannot move it. A SuperUser's own key may still pick an org
 * with X-Org-Id (`null` here means "use the normal header/default rules").
 */
export function apiKeyPinnedOrg(
  key: { org_id?: string | null },
  holder: { is_superuser: boolean },
): string | null {
  if (holder.is_superuser) return null;
  return key.org_id ?? null;
}
