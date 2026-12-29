/**
 * Navigation targets that Bureau relays from one user to another.
 *
 * Bring (bring_begin / bring_request / bring_navigate), summons
 * (summon_incoming), rings and force-invites all carry a URL that one
 * user supplies and another user's browser then navigates to. The only
 * legitimate value is a page of one of the suite's single-page apps on
 * the suite's own origin, so every one of those URLs is reduced to a
 * same-origin path by this one function: on the server when the URL
 * arrives, again when a stored target is read back, and in bureau-client
 * right before it navigates. All of them MUST agree, which is why the
 * rule lives here and not in any one consumer.
 *
 * Accepted input:
 *   - a root-relative path: `/b3/projects/abc?tab=board#top`
 *   - an absolute http(s) URL, as `window.location.href` reports it:
 *     `https://suite.example/b3/projects/abc`. Only the path, query and
 *     fragment are kept; the scheme and host are dropped, so the result
 *     always resolves against the receiving page's own origin.
 * In both cases the path must sit under one of SUITE_PAGE_MOUNTS (the
 * SPA mounts nginx serves), and not under that mount's api, ws or ingest
 * routes.
 *
 * Everything else returns null: other schemes (`javascript:`, `data:`,
 * `vbscript:`, `blob:`, ...), protocol-relative `//host/...`, paths that
 * would turn protocol-relative once the origin is dropped
 * (`https://a//b`), backslashes, whitespace or control characters before
 * the query, same-origin paths that are not app pages (`/`, `/t/...`,
 * `/files/...`, `/unsub/...`, `/b3/api/...`), path segments that decode
 * to a slash, and anything longer than SUITE_NAV_PATH_MAX_LENGTH.
 *
 * The query and fragment are not checked for backslashes or whitespace:
 * browsers leave a backslash unencoded there in `location.href`, and
 * nothing after the first `?` or `#` can change which origin or page the
 * URL points at (the URL parser encodes or drops the rest).
 */

/**
 * Longest navigation URL accepted (also the ring/summon body caps). 8 KiB
 * is nginx's default request-line limit (large_client_header_buffers
 * 4 8k), so no longer page URL can be loaded through the suite's nginx.
 */
export const SUITE_NAV_PATH_MAX_LENGTH = 8192;

/**
 * First path segment of every single-page app nginx serves: each is a
 * `location /<mount>/ { ... try_files ... /<mount>/index.html; }` block in
 * infra/nginx/nginx.conf (and the railway and with-site variants).
 * suite-nav-path.test.ts fails when this list and those files disagree,
 * so a new app is added here in the same change that adds its nginx
 * location.
 */
export const SUITE_PAGE_MOUNTS: readonly string[] = [
  'b3',
  'banter',
  'bay',
  'beacon',
  'bearing',
  'bench',
  'bill',
  'bin',
  'blank',
  'blast',
  'blip',
  'blueprint',
  'board',
  'bolt',
  'bond',
  'book',
  'brief',
  'bureau',
  'helpdesk',
];

const MOUNTS = new Set(SUITE_PAGE_MOUNTS);

/** Second path segments nginx sends to a service instead of the SPA. */
const SERVICE_SUBPATHS = new Set(['api', 'ws', 'ingest']);

const PARSE_BASE = 'http://suite-nav.invalid';

// C0 controls, space and DEL, plus the backslash (browsers treat it as a
// path separator in http(s) URLs, which turns `/\host` into `//host`).
function hasForbiddenChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || code === 0x5c) return true;
  }
  return false;
}

/** Everything before the first `?` or `#`: scheme, authority and path. */
function beforeQuery(value: string): string {
  const q = value.indexOf('?');
  const h = value.indexOf('#');
  const cut = q === -1 ? h : h === -1 ? q : Math.min(q, h);
  return cut === -1 ? value : value.slice(0, cut);
}

/**
 * True when `pathname` (already dot-segment-normalized by the URL parser)
 * is a page of one of the suite's SPAs. nginx percent-decodes the path,
 * %2F included, and merges repeated slashes before it picks a location,
 * so the check runs on decoded, non-empty segments, and a segment that
 * decodes to anything containing a slash or a dot segment is refused.
 */
function isSuitePagePath(pathname: string): boolean {
  const rawSegments = pathname.split('/').filter((s) => s.length > 0);
  const segments: string[] = [];
  for (const raw of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return false;
    }
    if (decoded.includes('/') || decoded.includes('\\')) return false;
    if (decoded === '.' || decoded === '..') return false;
    segments.push(decoded);
  }
  // The mount is matched literally: an escaped form such as `/%62%33/`
  // is not how any suite page reports itself.
  const mount = segments[0];
  if (mount === undefined || !MOUNTS.has(mount) || rawSegments[0] !== mount) return false;
  const sub = segments[1];
  return sub === undefined || !SERVICE_SUBPATHS.has(sub);
}

const HTTP_URL = /^https?:\/\//i;

/**
 * Reduce a relayed navigation URL to a same-origin suite page path, or
 * null when it is not one. See the module comment for the exact rule.
 */
export function toSuiteNavPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > SUITE_NAV_PATH_MAX_LENGTH) return null;
  if (hasForbiddenChar(beforeQuery(raw))) return null;

  let parsed: URL;
  if (raw.startsWith('/')) {
    if (raw.startsWith('//')) return null;
    try {
      parsed = new URL(raw, PARSE_BASE);
    } catch {
      return null;
    }
    if (parsed.origin !== PARSE_BASE) return null;
  } else if (HTTP_URL.test(raw)) {
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  } else {
    return null;
  }

  if (!isSuitePagePath(parsed.pathname)) return null;
  const path = parsed.pathname + parsed.search + parsed.hash;
  if (!path.startsWith('/') || path.startsWith('//')) return null;
  return path;
}
