/**
 * Shared SMTP config resolver. Two callers — api and worker — both need
 * to know "is there SMTP configured anywhere?" with EXACTLY the same
 * precedence rules. Historical drift between the api's env-only check
 * and the worker's DB+env check was the root cause of an invitation-
 * email bug where the api reported `email_sent: false` even when the
 * worker actually delivered the message.
 *
 * Design: the package is pure logic — it does NOT do its own DB query
 * (the two consumers run different drizzle-orm versions, which can't
 * share a `sql` builder at the type level). Each caller loads the
 * `smtp_*` rows from `system_settings` itself and passes a plain
 * `Record<string, unknown>` of {key → value} in. The resolver does the
 * precedence math, validation, and caching.
 *
 * Precedence per key:
 *   1. system_settings row (smtp_host / smtp_port / smtp_user /
 *      smtp_password / smtp_from / smtp_secure)
 *   2. Environment variable (SMTP_HOST / SMTP_PORT / SMTP_USER /
 *      SMTP_PASS / EMAIL_FROM)
 *
 * If host is missing in BOTH, the resolver returns null — the platform
 * cannot deliver email and callers should reflect that to users.
 *
 * Caching: in-process for 30s keyed on the host process. The
 * `clearSmtpConfigCache()` helper drops the cache so a setting that was
 * just edited reflects immediately on the next call (the route handler
 * for `PUT /system-settings/:key` should call it).
 */

// ─── Public types ─────────────────────────────────────────────────────

export interface SmtpEnv {
  SMTP_HOST?: string;
  SMTP_PORT?: number;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  EMAIL_FROM?: string;
}

export interface ResolvedSmtpConfig {
  host: string;
  port: number;
  user: string | null;
  pass: string | null;
  from: string;
  secure: boolean;
  source: 'db' | 'env' | 'mixed';
}

/**
 * The shape an organization stores in `organizations.settings.smtp` when it
 * configures its own relay. Every field is optional. A blank port, From
 * address or TLS flag is inherited from the platform/env layers below; a
 * blank `user` / `password` means "no credentials" and is never inherited.
 * A missing `host` means "no org override at all", so the resolver falls
 * straight through to the platform layer.
 *
 * The org-level resolution is its own precedence ladder, evaluated by
 * `resolveSmtpHierarchy`:
 *   1. per-org override (organizations.settings.smtp)
 *   2. platform singleton (system_settings smtp_* rows)
 *   3. environment variables (SMTP_HOST / SMTP_PORT / …)
 */
export interface OrgSmtpOverride {
  host?: string | null;
  port?: number | string | null;
  user?: string | null;
  password?: string | null;
  from?: string | null;
  secure?: boolean | string | null;
}

/** Where the EFFECTIVE config came from once org/platform/env are layered. */
export type SmtpResolutionLayer = 'org' | 'platform' | 'env';

export interface ResolvedSmtpConfigWithLayer extends ResolvedSmtpConfig {
  /**
   * Which layer supplied the host. `org` = the org's own relay won;
   * `platform`/`env` = the org has no override and we fell through to the
   * platform singleton (whose own `source` field still says db/env/mixed).
   */
  layer: SmtpResolutionLayer;
}

/**
 * `loadSettings` does the actual postgres read. Each caller wires it
 * to its own drizzle instance so the package itself stays version-
 * agnostic. The function must return a flat {key → value} map where
 * value is whatever the driver gave back (already-parsed JSON, a
 * JSON string, a number, a boolean, …). The resolver handles all
 * those shapes.
 */
export type SmtpSettingsLoader = () => Promise<Record<string, unknown>>;

const CACHE_TTL_MS = 30_000;
const FALLBACK_PORT = 587;
const FALLBACK_FROM = 'noreply@bigbluebam.com';
const SMTP_KEYS = [
  'smtp_host',
  'smtp_port',
  'smtp_user',
  'smtp_password',
  'smtp_from',
  'smtp_secure',
] as const;
export const SMTP_SETTING_KEYS: readonly string[] = SMTP_KEYS;

let cache: { value: ResolvedSmtpConfig | null; expiresAt: number } | null = null;

export function clearSmtpConfigCache(): void {
  cache = null;
}

// ─── Internal helpers ─────────────────────────────────────────────────

function parseStringOrNumberToInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const n = parseInt(value, 10);
    return Number.isNaN(n) ? null : n;
  }
  return null;
}

function parseBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

/**
 * The `value` column on `system_settings` is JSONB; depending on the
 * driver/route the caller went through, the value can arrive as the
 * already-parsed object/primitive OR as a JSON-encoded string. Both
 * shapes are handled here so the consumer doesn't have to care.
 */
function normalizeRow(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

// ─── Public API ───────────────────────────────────────────────────────

/**
 * Resolve the effective SMTP config from already-loaded settings + env.
 * Pure function — no I/O, no caching. Use this when you have the
 * settings in hand and just need the precedence math. The cached entry
 * point is `getSmtpConfig` below.
 *
 * Every value runs through `normalizeRow` first to peel a potential
 * JSON-string wrapper. The system_settings PUT handler stringifies
 * everything it stores via `JSON.stringify`, and depending on the
 * driver/column config the read can come back as the already-parsed
 * primitive OR as the raw stringified form. Without the peel a host
 * of "smtp.example.com" arrives as the literal six-byte string
 * `"smtp.example.com"` (quotes included), nodemailer hands that to
 * DNS, and you get `queryA EBADNAME "smtp.example.com"` in worker
 * logs — the exact crash that the Railway worker hit before this
 * fix landed.
 */
export function resolveSmtpFromSettings(
  settings: Record<string, unknown>,
  env: SmtpEnv,
): ResolvedSmtpConfig | null {
  const rawHost = normalizeRow(settings.smtp_host);
  const dbHost = typeof rawHost === 'string' && rawHost.length > 0 ? rawHost : null;
  const dbPort = parseStringOrNumberToInt(normalizeRow(settings.smtp_port));
  const rawUser = normalizeRow(settings.smtp_user);
  const dbUser = typeof rawUser === 'string' && rawUser.length > 0 ? rawUser : null;
  const rawPass = normalizeRow(settings.smtp_password);
  const dbPass = typeof rawPass === 'string' && rawPass.length > 0 ? rawPass : null;
  const rawFrom = normalizeRow(settings.smtp_from);
  const dbFrom = typeof rawFrom === 'string' && rawFrom.length > 0 ? rawFrom : null;
  const dbSecure = parseBoolean(normalizeRow(settings.smtp_secure));

  const host = dbHost ?? env.SMTP_HOST ?? null;
  if (!host) return null;

  const port = dbPort ?? env.SMTP_PORT ?? FALLBACK_PORT;
  const user = dbUser ?? env.SMTP_USER ?? null;
  const pass = dbPass ?? env.SMTP_PASS ?? null;
  const from = dbFrom ?? env.EMAIL_FROM ?? FALLBACK_FROM;
  const secure = dbSecure ?? port === 465;

  const anyFromDb = Boolean(
    dbHost || dbPort !== null || dbUser || dbPass || dbFrom || dbSecure !== null,
  );
  const anyFromEnv = Boolean(env.SMTP_HOST || env.SMTP_USER || env.SMTP_PASS);
  let source: ResolvedSmtpConfig['source'] = 'env';
  if (anyFromDb && !anyFromEnv) source = 'db';
  else if (anyFromDb && anyFromEnv) source = 'mixed';

  return { host, port, user, pass, from, secure, source };
}

/**
 * Cached + loader-driven resolver. Calls `loadSettings()` once per TTL
 * to grab the smtp_* rows, then runs the precedence math. Returns null
 * when no host is available anywhere.
 */
export async function getSmtpConfig(
  loadSettings: SmtpSettingsLoader,
  env: SmtpEnv,
): Promise<ResolvedSmtpConfig | null> {
  const now = Date.now();
  if (cache && cache.expiresAt > now) return cache.value;

  let settings: Record<string, unknown> = {};
  try {
    settings = await loadSettings();
  } catch {
    // Don't crash on a transient DB blip; fall through to env-only.
  }
  const resolved = resolveSmtpFromSettings(settings, env);
  cache = { value: resolved, expiresAt: now + CACHE_TTL_MS };
  return resolved;
}

/**
 * Cheap "is there any usable SMTP at all?" probe. Same cache as
 * `getSmtpConfig`. Use this where a route only needs a yes/no — e.g.
 * when telling the client whether the platform will actually deliver
 * an email that was just enqueued.
 */
export async function isSmtpConfigured(
  loadSettings: SmtpSettingsLoader,
  env: SmtpEnv,
): Promise<boolean> {
  const cfg = await getSmtpConfig(loadSettings, env);
  return cfg !== null && Boolean(cfg.host);
}

// ─── Org → platform → env hierarchy ───────────────────────────────────

/**
 * Normalize an org override into a fully-resolved config, or null when the
 * org has no usable host of its own. An override with no host (or only
 * blank/whitespace host) is treated as "no override" so the caller falls
 * through to the platform layer.
 *
 * Credentials belong to the host they were issued for. The org layer uses
 * ONLY the org's own `user` / `password`: a blank field resolves to null and
 * is never filled from the platform/env layer, because the platform relay
 * credentials must only ever be presented to the platform relay host.
 *
 * Non-secret fields (port, From address, TLS flag) still fall back to the
 * platform/env config the caller passes as `fallback`, so an org can point
 * at its own relay while inheriting, say, the platform From address.
 */
function resolveOrgOverride(
  override: OrgSmtpOverride | null | undefined,
  fallback: ResolvedSmtpConfig | null,
): ResolvedSmtpConfig | null {
  if (!override) return null;
  const rawHost = normalizeRow(override.host);
  const host = typeof rawHost === 'string' && rawHost.trim().length > 0 ? rawHost.trim() : null;
  if (!host) return null;

  const port =
    parseStringOrNumberToInt(normalizeRow(override.port)) ??
    fallback?.port ??
    FALLBACK_PORT;
  const rawUser = normalizeRow(override.user);
  const user = typeof rawUser === 'string' && rawUser.length > 0 ? rawUser : null;
  const rawPass = normalizeRow(override.password);
  const pass = typeof rawPass === 'string' && rawPass.length > 0 ? rawPass : null;
  const rawFrom = normalizeRow(override.from);
  const from =
    typeof rawFrom === 'string' && rawFrom.length > 0
      ? rawFrom
      : (fallback?.from ?? FALLBACK_FROM);
  const secure = parseBoolean(normalizeRow(override.secure)) ?? fallback?.secure ?? port === 465;

  return { host, port, user, pass, from, secure, source: 'db' };
}

/**
 * Layer org → platform → env and return the effective config plus which
 * layer won the host. Pure function — no I/O. Callers load the org override
 * (organizations.settings.smtp) and the platform smtp_* rows themselves.
 *
 *   1. If the org has its own relay host, that wins (layer 'org').
 *   2. Otherwise the platform singleton + env precedence applies, exactly
 *      as `resolveSmtpFromSettings` does today (layer 'platform' when the
 *      platform DB contributed, 'env' when only env vars did).
 *   3. Returns null only when NO layer has a host.
 */
export function resolveSmtpHierarchy(
  orgOverride: OrgSmtpOverride | null | undefined,
  platformSettings: Record<string, unknown>,
  env: SmtpEnv,
): ResolvedSmtpConfigWithLayer | null {
  const platform = resolveSmtpFromSettings(platformSettings, env);

  const org = resolveOrgOverride(orgOverride, platform);
  if (org) return { ...org, layer: 'org' };

  if (!platform) return null;
  const layer: SmtpResolutionLayer = platform.source === 'env' ? 'env' : 'platform';
  return { ...platform, layer };
}

/**
 * Loader that returns a single org's SMTP override object (the
 * `organizations.settings.smtp` sub-object) or null/undefined when the org
 * has none. Each caller wires it to its own drizzle instance.
 */
export type OrgSmtpLoader = (orgId: string) => Promise<OrgSmtpOverride | null | undefined>;

// Per-org cache. Keyed by org id so two orgs sending concurrently never
// see each other's relay. Same 30s TTL as the platform cache.
const orgCache = new Map<string, { value: ResolvedSmtpConfigWithLayer | null; expiresAt: number }>();

/** Drop the cached org config(s). Pass an org id to clear just one. */
export function clearOrgSmtpConfigCache(orgId?: string): void {
  if (orgId) orgCache.delete(orgId);
  else orgCache.clear();
}

/**
 * Cached org-aware resolver. Reads the org override + the platform smtp_*
 * rows once per TTL and layers them. Returns null when no layer has a host.
 */
export async function getSmtpConfigForOrg(
  orgId: string,
  loadOrgOverride: OrgSmtpLoader,
  loadPlatformSettings: SmtpSettingsLoader,
  env: SmtpEnv,
): Promise<ResolvedSmtpConfigWithLayer | null> {
  const now = Date.now();
  const cached = orgCache.get(orgId);
  if (cached && cached.expiresAt > now) return cached.value;

  let override: OrgSmtpOverride | null | undefined;
  let platformSettings: Record<string, unknown> = {};
  try {
    override = await loadOrgOverride(orgId);
  } catch {
    override = null;
  }
  try {
    platformSettings = await loadPlatformSettings();
  } catch {
    // Fall through to env-only on a transient DB blip.
  }
  const resolved = resolveSmtpHierarchy(override, platformSettings, env);
  orgCache.set(orgId, { value: resolved, expiresAt: now + CACHE_TTL_MS });
  return resolved;
}

// ─── Org relay destination policy ─────────────────────────────────────
//
// An org-chosen relay must be a public mail server on a mail port. The
// platform relay (system_settings / env) is SuperUser-controlled and is NOT
// subject to this policy, so an operator who needs an internal relay (for
// example MailHog in development) configures it as the platform relay.
//
// The policy is checked when the org saves its relay, again right before the
// api's relay test connects, and again before the worker sends org mail, so a
// stored hostname whose DNS later moves to a private address is still refused.

/** Ports an org relay may use: SMTP, SMTPS, submission, and the common alternate. */
export const ORG_SMTP_ALLOWED_PORTS: readonly number[] = [25, 465, 587, 2525];

export type SmtpDestinationCheck = { ok: true } | { ok: false; field: 'host' | 'port'; reason: string };

/** Result of the full check including DNS. `address` is null when the host does not resolve. */
export type OrgSmtpRelayCheck =
  | { ok: true; address: string | null }
  | { ok: false; field: 'host' | 'port'; reason: string };

/** DNS lookup the caller supplies (for example `dns.promises.lookup(h, { all: true })`). */
export type SmtpHostLookup = (hostname: string) => Promise<ReadonlyArray<{ address: string }>>;

const BLOCKED_IPV4_CIDRS: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // private (includes the default docker bridge range)
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
];

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    // No leading zeros: some resolvers read "012" as octal.
    if (!/^(0|[1-9]\d{0,2})$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

function isBlockedIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return true;
  for (const [base, bits] of BLOCKED_IPV4_CIDRS) {
    const b = ipv4ToInt(base) ?? 0;
    const size = 2 ** (32 - bits);
    if (n >= b && n < b + size) return true;
  }
  return false;
}

function isBlockedIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  // IPv4-mapped / IPv4-compatible forms: judge the embedded IPv4 address.
  const dotted = lower.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) return true; // never a legitimate relay address; also covers ::ffff:a.b.c.d
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('::ffff:')) return true; // IPv4-mapped in hex form
  const first = lower.split(':')[0] ?? '';
  const head = first.length === 0 ? 0 : Number.parseInt(first, 16);
  if (Number.isNaN(head)) return true;
  if ((head & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((head & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((head & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((head & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (lower.startsWith('2001:db8:') || lower.startsWith('2001:0db8:')) return true; // documentation
  if (lower.startsWith('64:ff9b:')) return true; // NAT64, embeds an IPv4 address
  if (lower.startsWith('100::') || lower.startsWith('100:0:0:0:')) return true; // discard-only
  if (first.length === 0) return true; // any other "::x" compressed-leading form
  return false;
}

function isIpv6Literal(value: string): boolean {
  if (!value.includes(':') || !/^[0-9a-f:.]+$/i.test(value)) return false;
  let s = value;
  const v4Tail = s.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4Tail) {
    if (ipv4ToInt(v4Tail[2] ?? '') === null) return false;
    s = `${v4Tail[1] ?? ''}0:0`; // an embedded IPv4 address occupies two groups
  }
  const halves = s.split('::');
  if (halves.length > 2) return false;
  const groups = (part: string | undefined) => (part ? part.split(':') : []);
  const all = [...groups(halves[0]), ...(halves.length === 2 ? groups(halves[1]) : [])];
  if (all.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return false;
  return halves.length === 2 ? all.length < 8 : all.length === 8;
}

function ipFamily(value: string): 4 | 6 | 0 {
  if (ipv4ToInt(value) !== null) return 4;
  if (isIpv6Literal(value)) return 6;
  return 0;
}

/** True when `address` (an IP literal) is a public unicast address. */
export function isPublicSmtpAddress(address: string): boolean {
  const clean = address.trim().replace(/^\[|\]$/g, '');
  const family = ipFamily(clean);
  if (family === 4) return !isBlockedIpv4(clean);
  if (family === 6) return !isBlockedIpv6(clean);
  return false;
}

/** Strip whitespace, IPv6 brackets and a trailing root dot; lowercase. */
export function normalizeSmtpHost(host: string): string {
  return host.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

const INTERNAL_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa', '.localdomain'];

/**
 * Synchronous part of the org relay policy: the port is a mail port, an IP
 * literal is a public address, and a hostname is a fully-qualified public
 * name (a single-label name such as a container service name, `localhost`,
 * or an internal-only suffix is refused, as is a name whose last label is
 * numeric, which resolvers may read as an IP address).
 */
export function checkOrgSmtpDestination(host: string, port: number): SmtpDestinationCheck {
  if (!ORG_SMTP_ALLOWED_PORTS.includes(port)) {
    return {
      ok: false,
      field: 'port',
      reason: `SMTP port must be one of ${ORG_SMTP_ALLOWED_PORTS.join(', ')}.`,
    };
  }
  const h = normalizeSmtpHost(host);
  if (h.length === 0 || h.length > 253) {
    return { ok: false, field: 'host', reason: 'SMTP host is required.' };
  }
  const family = ipFamily(h);
  if (family !== 0) {
    return isPublicSmtpAddress(h)
      ? { ok: true }
      : { ok: false, field: 'host', reason: 'SMTP host must be a public address, not a private or internal one.' };
  }
  const internal = {
    ok: false as const,
    field: 'host' as const,
    reason: 'SMTP host must be a public mail server name (for example smtp.yourdomain.com).',
  };
  if (!/^[a-z0-9.-]+$/.test(h)) return internal;
  const labels = h.split('.');
  if (labels.length < 2) return internal;
  if (labels.some((l) => l.length === 0 || l.length > 63 || l.startsWith('-') || l.endsWith('-'))) {
    return internal;
  }
  if (!/^[a-z][a-z0-9-]*$/.test(labels[labels.length - 1] ?? '')) return internal;
  if (h === 'localhost' || INTERNAL_SUFFIXES.some((s) => h.endsWith(s))) return internal;
  return { ok: true };
}

/**
 * Full org relay check: the synchronous policy plus DNS. Every address the
 * host resolves to must be public. `address` is the first resolved address,
 * which callers that open a connection should connect to (so the address
 * that was checked is the one that is used); it is null when the host does
 * not resolve, which a caller that needs to connect must treat as a failure.
 */
export async function checkOrgSmtpRelay(
  host: string,
  port: number,
  lookup: SmtpHostLookup,
): Promise<OrgSmtpRelayCheck> {
  const policy = checkOrgSmtpDestination(host, port);
  if (!policy.ok) return policy;
  const h = normalizeSmtpHost(host);
  if (ipFamily(h) !== 0) return { ok: true, address: h };

  let records: ReadonlyArray<{ address: string }>;
  try {
    records = await lookup(h);
  } catch {
    return { ok: true, address: null };
  }
  const first = records[0];
  if (!first) return { ok: true, address: null };
  for (const r of records) {
    if (!isPublicSmtpAddress(r.address)) {
      return {
        ok: false,
        field: 'host',
        reason: 'SMTP host resolves to a private or internal address.',
      };
    }
  }
  return { ok: true, address: first.address };
}
