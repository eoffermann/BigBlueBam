/**
 * Outbound URL guard: the one rule for every server-side request to a URL
 * that a user, an org admin or an uploaded file can influence (LLM provider
 * endpoints, Slack webhooks, agent runner webhooks, Banter link previews and
 * STT/TTS probes, Book ICS feeds, Slack import file downloads, page-title
 * fetches).
 *
 * Node only (imports node:dns, node:net and undici), so it lives behind its
 * own subpath export: `@bigbluebam/shared/outbound-url`. The package's main
 * entry stays free of these imports.
 *
 * The rule:
 *   - http: or https: only (https: only when the caller asks for it).
 *   - The destination must be a public internet host. Refused:
 *       * single-label hostnames (docker / compose service names such as
 *         `api`, `minio`, `qdrant`, `voice-agent`), `localhost` and
 *         `*.localhost`, and the internal suffixes `.internal` (this covers
 *         `*.railway.internal`, `host.docker.internal` and
 *         `metadata.google.internal`), `.local`, `.localdomain`,
 *         `.home.arpa`;
 *       * IPv4 loopback, private, link-local (cloud metadata), CGNAT,
 *         benchmarking, documentation, multicast and reserved ranges;
 *       * IPv6 unspecified, loopback, unique-local, link-local, site-local,
 *         multicast and documentation ranges, plus every IPv6 form that
 *         embeds an IPv4 address (v4-mapped in dotted or hex form,
 *         v4-compatible, NAT64, 6to4) when the embedded address is refused.
 *   - Hostnames are checked again after DNS resolution, inside the socket
 *     connect, so the address that is actually dialed is the one that was
 *     checked (a name that resolves to a private address, or that changes
 *     its answer between check and connect, is refused).
 *   - Redirects are never followed automatically. safeFetch follows up to
 *     `maxRedirects` hops itself and applies the full rule to every hop.
 *
 * Operator exemptions are scoped by purpose. A caller opts into one with
 * `operatorExemption`, and only that purpose's environment variable is read
 * (for the URL, every redirect hop and the DNS check):
 *
 *   - 'llm'     BBB_OUTBOUND_ALLOWED_LLM_HOSTS: exact hostnames of AI model
 *               providers (LLM, speech-to-text, text-to-speech) an admin
 *               may point at, for example a self-hosted http://ollama:11434.
 *   - 'webhook' BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS: exact hostnames of agent
 *               runner webhook receivers.
 *   - 'ics'     BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES: exact URL prefixes
 *               (scheme, host, port and a path ending in '/') of calendar
 *               feeds. Any user can add an ICS feed, so this exemption never
 *               covers a whole host, only paths under the listed prefix.
 *
 * Requests that any member or guest can trigger (Banter link previews, task
 * link titles, Slack import file downloads) pass no purpose, so no operator
 * setting ever widens them. Only operators can set these variables; no
 * request field can.
 *
 * KEEP IN STEP: the voice agent (Python, so it cannot import this file)
 * carries a port of isBlockedAddress and hostnameRefusal in
 * apps/voice-agent/src/recording_source.py. A change to the address or
 * hostname rules here must be made there too. What is checked
 * automatically: both isBlockedAddress implementations are run over the
 * generated corpus test/fixtures/outbound-address-corpus.json (regenerate
 * it with scripts/gen-outbound-address-corpus.mjs after an intended
 * change), and the Python test diffs its copy of the isBlockedAddress
 * tables in test/outbound-url.test.ts. hostnameRefusal has no shared
 * corpus; its port is checked only by the Python test's own cases.
 */

import { lookup as dnsLookupCb, type LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import { Agent, Dispatcher1Wrapper, type Dispatcher } from 'undici';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class OutboundUrlError extends Error {
  readonly code = 'OUTBOUND_URL_REFUSED';
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'OutboundUrlError';
  }
}

export class OutboundBodyTooLargeError extends Error {
  readonly code = 'OUTBOUND_BODY_TOO_LARGE';
  constructor(public readonly maxBytes: number) {
    super(`Response body exceeds ${maxBytes} bytes`);
    this.name = 'OutboundBodyTooLargeError';
  }
}

// ---------------------------------------------------------------------------
// Address ranges
// ---------------------------------------------------------------------------

const BLOCKED_IPV4_CIDRS: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC1918
  ['100.64.0.0', 10], // CGNAT (Alibaba Cloud metadata is 100.100.100.200)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata 169.254.169.254
  ['172.16.0.0', 12], // RFC1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // RFC1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
];

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

const BLOCKED_IPV4_RANGES = BLOCKED_IPV4_CIDRS.map(([base, bits]) => {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return { net: (ipv4ToInt(base)! & mask) >>> 0, mask };
});

function isBlockedIPv4Int(n: number): boolean {
  return BLOCKED_IPV4_RANGES.some((r) => ((n & r.mask) >>> 0) === r.net);
}

/** Expand an IPv6 literal (brackets, zone id and embedded IPv4 allowed) to 8 hextets. */
function parseIPv6(input: string): number[] | null {
  let s = input.replace(/^\[|\]$/g, '');
  const pct = s.indexOf('%');
  if (pct >= 0) s = s.slice(0, pct);
  if (isIP(s) !== 6) return null;

  let v4Tail: number[] | null = null;
  const lastColon = s.lastIndexOf(':');
  const last = s.slice(lastColon + 1);
  if (last.includes('.')) {
    const n = ipv4ToInt(last);
    if (n === null) return null;
    v4Tail = [(n >>> 16) & 0xffff, n & 0xffff];
    s = `${s.slice(0, lastColon + 1)}0:0`;
  }

  const halves = s.split('::');
  if (halves.length > 2) return null;
  const toHextets = (part: string) => (part === '' ? [] : part.split(':').map((h) => Number.parseInt(h, 16)));
  const head = toHextets(halves[0] ?? '');
  const tail = halves.length === 2 ? toHextets(halves[1] ?? '') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const out = [...head, ...new Array<number>(fill).fill(0), ...tail];
  if (out.length !== 8 || out.some((h) => Number.isNaN(h) || h < 0 || h > 0xffff)) return null;
  if (v4Tail) {
    out[6] = v4Tail[0]!;
    out[7] = v4Tail[1]!;
  }
  return out;
}

function isBlockedIPv6Hextets(h: number[]): boolean {
  const [h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0, h6 = 0, h7 = 0] = h;
  const embeddedV4 = ((h6 << 16) | h7) >>> 0;

  // ::/96 (unspecified, loopback, v4-compatible) and ::ffff:0:0/96 (v4-mapped)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && (h5 === 0 || h5 === 0xffff)) {
    if (h5 === 0 && h6 === 0 && (h7 === 0 || h7 === 1)) return true; // :: and ::1
    return isBlockedIPv4Int(embeddedV4);
  }
  // ::ffff:0:0:0/96 (SIIT translated)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return isBlockedIPv4Int(embeddedV4);
  }
  // 64:ff9b::/96 NAT64 well-known prefix; 64:ff9b:1::/48 local-use NAT64
  if (h0 === 0x64 && h1 === 0xff9b) {
    if (h2 === 1) return true;
    return isBlockedIPv4Int(embeddedV4);
  }
  // 100::/64 discard-only
  if (h0 === 0x100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
  // 2001::/23 IETF protocol assignments (Teredo, ORCHID, ...) and 2001:db8::/32 documentation
  if (h0 === 0x2001 && (h1 < 0x200 || h1 === 0xdb8)) return true;
  // 2002::/16 6to4: embedded IPv4 in hextets 1-2
  if (h0 === 0x2002) return isBlockedIPv4Int(((h1 << 16) | h2) >>> 0);
  // fc00::/7 unique local
  if ((h0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local, fec0::/10 site-local
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 multicast
  if ((h0 & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * True when an IP address literal (v4 or v6, brackets allowed) is not a
 * public internet address. Anything that is not a parseable IP returns
 * true as well, so a caller can never treat garbage as "public".
 */
export function isBlockedAddress(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '');
  const v = isIP(clean.split('%')[0] ?? '');
  if (v === 4) {
    const n = ipv4ToInt(clean);
    return n === null ? true : isBlockedIPv4Int(n);
  }
  if (v === 6) {
    const h = parseIPv6(clean);
    return h === null ? true : isBlockedIPv6Hextets(h);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Hostname rules
// ---------------------------------------------------------------------------

const INTERNAL_SUFFIXES = ['.localhost', '.internal', '.local', '.localdomain', '.home.arpa'];

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

/** The purposes an operator can exempt destinations for. */
export type OperatorExemptionPurpose = 'llm' | 'webhook' | 'ics';

/** Environment variable read for each purpose. */
export const OPERATOR_EXEMPTION_ENV: Readonly<Record<OperatorExemptionPurpose, string>> = {
  llm: 'BBB_OUTBOUND_ALLOWED_LLM_HOSTS',
  webhook: 'BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS',
  ics: 'BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES',
};

function envList(purpose: OperatorExemptionPurpose, env: NodeJS.ProcessEnv): string[] {
  return (env[OPERATOR_EXEMPTION_ENV[purpose]] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

interface UrlPrefix {
  origin: string;
  path: string;
}

/**
 * URL prefixes for a prefix-scoped purpose ('ics'). An entry counts only
 * when it is an http(s) URL with no credentials, query or fragment whose
 * path ends in '/'; anything else (a bare hostname included) is ignored.
 */
function operatorUrlPrefixes(purpose: OperatorExemptionPurpose, env: NodeJS.ProcessEnv): UrlPrefix[] {
  if (purpose !== 'ics') return [];
  const out: UrlPrefix[] = [];
  for (const entry of envList(purpose, env)) {
    let u: URL;
    try {
      u = new URL(entry);
    } catch {
      continue;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
    if (u.username || u.password || u.search || u.hash || !u.pathname.endsWith('/')) continue;
    out.push({ origin: u.origin, path: u.pathname });
  }
  return out;
}

/**
 * Hostnames an operator has exempted for one purpose (for 'ics', the hosts
 * of the listed URL prefixes). No purpose means no exemption.
 */
export function operatorExemptHosts(
  purpose: OperatorExemptionPurpose | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Set<string> {
  if (!purpose) return new Set();
  if (purpose === 'ics') {
    return new Set(operatorUrlPrefixes(purpose, env).map((p) => normalizeHost(new URL(p.origin).hostname)));
  }
  return new Set(envList(purpose, env).map(normalizeHost).filter((h) => h.length > 0));
}

/** True when an operator exempted this exact URL for the given purpose. */
function isOperatorExemptUrl(url: URL, purpose: OperatorExemptionPurpose | undefined): boolean {
  if (!purpose) return false;
  if (purpose === 'ics') {
    if (url.username || url.password) return false;
    return operatorUrlPrefixes(purpose, process.env).some(
      (p) => url.origin === p.origin && url.pathname.startsWith(p.path),
    );
  }
  return operatorExemptHosts(purpose).has(normalizeHost(url.hostname));
}

function hostnameRefusal(host: string): string | null {
  if (host === 'localhost') return `Hostname "${host}" is not allowed`;
  for (const suffix of INTERNAL_SUFFIXES) {
    if (host.endsWith(suffix)) return `Hostname "${host}" is an internal address`;
  }
  if (!host.includes('.')) {
    return `Hostname "${host}" is not a public internet hostname`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Synchronous URL check
// ---------------------------------------------------------------------------

export interface OutboundUrlPolicy {
  /** Refuse http: (default false). */
  requireHttps?: boolean;
  /**
   * Restrict destinations to hosts this predicate accepts (applied to every
   * redirect hop too). The public-address rule still applies on top.
   */
  allowHost?: (host: string) => boolean;
  /**
   * Restrict destinations to these ports (applied to every redirect hop
   * too). A URL with no explicit port counts as 80 for http: and 443 for
   * https:. Requests any member or guest can trigger pass
   * WEB_PORTS_ONLY so they can only reach ordinary web servers. A URL the
   * operator exempted for this request's purpose may use any port.
   */
  allowedPorts?: readonly number[];
  /**
   * Honor the operator exemption list for this purpose (see the module
   * comment). Leave unset for any request a member or guest can trigger.
   */
  operatorExemption?: OperatorExemptionPurpose;
}

export type OutboundUrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/** The standard web ports, for requests any member or guest can trigger. */
export const WEB_PORTS_ONLY: readonly number[] = [80, 443];

function effectivePort(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === 'https:' ? 443 : 80;
}

/**
 * Parse-time check: scheme, host allowlist, hostname rules and literal IP
 * ranges. No DNS. Use it for save-time validation (clear error messages);
 * the authoritative check at request time is safeFetch.
 */
export function checkOutboundUrl(raw: string | URL, policy: OutboundUrlPolicy = {}): OutboundUrlCheck {
  let url: URL;
  try {
    url = typeof raw === 'string' ? new URL(raw) : new URL(raw.toString());
  } catch {
    return { ok: false, reason: 'Invalid URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'Only http and https URLs are allowed' };
  }
  if (policy.requireHttps && url.protocol !== 'https:') {
    return { ok: false, reason: 'Only https URLs are allowed' };
  }
  const host = normalizeHost(url.hostname);
  if (!host) return { ok: false, reason: 'URL has no host' };
  if (policy.allowHost && !policy.allowHost(host)) {
    return { ok: false, reason: `Host "${host}" is not an allowed destination` };
  }
  // An operator exemption names an exact host (or URL prefix), so it may use
  // any port, for example a self-hosted http://ollama:11434.
  if (isOperatorExemptUrl(url, policy.operatorExemption)) return { ok: true, url };
  if (policy.allowedPorts && !policy.allowedPorts.includes(effectivePort(url))) {
    return { ok: false, reason: `Port ${effectivePort(url)} is not an allowed destination port` };
  }

  if (isIP(host) !== 0) {
    if (isBlockedAddress(host)) {
      return { ok: false, reason: 'Private, loopback, link-local and reserved addresses are not allowed' };
    }
    return { ok: true, url };
  }
  const refusal = hostnameRefusal(host);
  if (refusal) return { ok: false, reason: refusal };
  return { ok: true, url };
}

/** Throwing form of checkOutboundUrl. */
export function assertOutboundUrl(raw: string | URL, policy: OutboundUrlPolicy = {}): URL {
  const r = checkOutboundUrl(raw, policy);
  if (!r.ok) throw new OutboundUrlError(r.reason);
  return r.url;
}

// ---------------------------------------------------------------------------
// Connect-time check (DNS answers)
// ---------------------------------------------------------------------------

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;
export type DnsLookupAll = (
  hostname: string,
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

const defaultLookupAll: DnsLookupAll = (hostname, callback) => {
  dnsLookupCb(hostname, { all: true, verbatim: true }, (err, addresses) => callback(err, addresses ?? []));
};

/**
 * net.connect-compatible lookup that resolves every address for the host,
 * refuses the connection if ANY of them is not public, and otherwise hands
 * back the vetted addresses (so the socket dials exactly what was checked).
 * Handles both the single-address and the `all: true` (autoSelectFamily)
 * calling conventions.
 *
 * With a purpose, hosts the operator exempted for that purpose may resolve
 * to private addresses. That is safe for prefix-scoped purposes too: every
 * URL (and redirect hop) is checked against the prefix before it is dialed.
 */
export function createGuardedLookup(
  lookupAll: DnsLookupAll = defaultLookupAll,
  purpose?: OperatorExemptionPurpose,
) {
  return function guardedLookup(
    hostname: string,
    options: { all?: boolean; family?: number | string } | number | undefined,
    callback: LookupCallback,
  ): void {
    const host = normalizeHost(hostname);
    const wantAll = typeof options === 'object' && options !== null && options.all === true;
    lookupAll(host, (err, addresses) => {
      if (err) return callback(err, wantAll ? [] : '', 0);
      if (!addresses || addresses.length === 0) {
        return callback(new OutboundUrlError('DNS returned no addresses'), wantAll ? [] : '', 0);
      }
      if (!operatorExemptHosts(purpose).has(host)) {
        for (const a of addresses) {
          if (isBlockedAddress(a.address)) {
            return callback(
              new OutboundUrlError(`Hostname "${host}" resolves to a private or internal address`),
              wantAll ? [] : '',
              0,
            );
          }
        }
      }
      if (wantAll) return callback(null, addresses);
      const first = addresses[0]!;
      return callback(null, first.address, first.family);
    });
  };
}

const sharedDispatchers = new Map<OperatorExemptionPurpose | 'none', Dispatcher>();

/**
 * Dispatcher whose socket connect runs the guarded lookup (for `purpose`,
 * when given). Wrapped in Dispatcher1Wrapper so it works with Node's
 * built-in fetch whichever handler API that Node version's bundled undici
 * uses (Node 22 bundles undici 6, which speaks the older handler API).
 */
export function createGuardedDispatcher(lookupAll?: DnsLookupAll, purpose?: OperatorExemptionPurpose): Dispatcher {
  const agent = new Agent({
    connect: {
      lookup: createGuardedLookup(lookupAll, purpose) as never,
    },
  });
  return new Dispatcher1Wrapper(agent);
}

/** One shared dispatcher per purpose, so connections never cross purposes. */
function guardedDispatcher(purpose?: OperatorExemptionPurpose): Dispatcher {
  const key = purpose ?? 'none';
  let d = sharedDispatchers.get(key);
  if (!d) {
    d = createGuardedDispatcher(undefined, purpose);
    sharedDispatchers.set(key, d);
  }
  return d;
}

// ---------------------------------------------------------------------------
// safeFetch
// ---------------------------------------------------------------------------

export interface SafeFetchOptions extends OutboundUrlPolicy {
  /**
   * Redirect hops to follow (each one re-checked). 0 means a 3xx response
   * is returned to the caller as-is. Default 3.
   */
  maxRedirects?: number;
  /** Whole-request timeout in ms, covering every hop. Default 15000. */
  timeoutMs?: number;
  /**
   * Defaults to the global fetch (looked up per call), always given the
   * guarded dispatcher and redirect: 'manual'.
   */
  fetchImpl?: typeof fetch;
  /** Test seam for the dispatcher's DNS resolution. */
  dispatcher?: Dispatcher;
}

const SENSITIVE_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];

function unwrapGuardError(err: unknown): unknown {
  let cur: unknown = err;
  for (let i = 0; i < 5 && cur; i++) {
    if (cur instanceof OutboundUrlError) return cur;
    cur = (cur as { cause?: unknown }).cause;
  }
  return err;
}

/**
 * fetch() for user-influenced URLs. Applies the outbound rule to the URL and
 * to every redirect hop, dials only vetted addresses, never lets fetch
 * follow redirects itself, and bounds the whole exchange with a timeout.
 *
 * Throws OutboundUrlError when a destination is refused. The returned
 * Response body is unread: use readBodyCapped() to read it with a size cap.
 */
export async function safeFetch(
  rawUrl: string | URL,
  init: RequestInit = {},
  opts: SafeFetchOptions = {},
): Promise<Response> {
  const maxRedirects = opts.maxRedirects ?? 3;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const dispatcher = opts.dispatcher ?? guardedDispatcher(opts.operatorExemption);

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;

  let current = assertOutboundUrl(rawUrl, opts);
  let method = (init.method ?? 'GET').toUpperCase();
  let body = init.body;
  // The caller's headers go out untouched on the first hop; they are only
  // rebuilt when a redirect needs credentials or body headers removed.
  let headers: RequestInit['headers'] = init.headers;

  for (let hop = 0; ; hop++) {
    let res: Response;
    try {
      res = await doFetch(current.toString(), {
        ...init,
        method,
        body,
        headers,
        signal,
        redirect: 'manual',
        // undici init field; lib.dom's RequestInit does not declare it.
        dispatcher,
      } as unknown as RequestInit);
    } catch (err) {
      throw unwrapGuardError(err);
    }

    const isRedirect = res.status >= 300 && res.status < 400 && res.status !== 304;
    if (!isRedirect || maxRedirects === 0) return res;

    const location = res.headers.get('location');
    await res.body?.cancel().catch(() => {});
    if (!location) throw new OutboundUrlError(`Redirect (${res.status}) without a Location header`);
    if (hop >= maxRedirects) throw new OutboundUrlError('Too many redirects');

    const next = assertOutboundUrl(new URL(location, current), opts);
    const nextHeaders = new Headers(headers ?? {});
    if (next.origin !== current.origin) {
      for (const h of SENSITIVE_HEADERS) nextHeaders.delete(h);
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = 'GET';
      body = undefined;
      nextHeaders.delete('content-type');
      nextHeaders.delete('content-length');
    }
    headers = nextHeaders;
    current = next;
  }
}

/**
 * Read a response body into a Buffer, stopping (and throwing
 * OutboundBodyTooLargeError) as soon as it passes maxBytes, so a huge or
 * endless body never lands in memory.
 */
export async function readBodyCapped(res: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new OutboundBodyTooLargeError(maxBytes);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) throw new OutboundBodyTooLargeError(maxBytes);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}

/** Read at most maxBytes of the body as UTF-8 text, silently truncating. */
export async function readBodyPrefix(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks).subarray(0, maxBytes));
}
