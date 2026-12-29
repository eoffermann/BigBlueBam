/**
 * Navigation targets that Bureau relays from one user to another.
 *
 * Bring (bring_begin / bring_request / bring_navigate), summons
 * (summon_incoming), rings and force-invites all carry a URL that one
 * user supplies and another user's browser then navigates to. The only
 * legitimate value is a page of this suite on the suite's own origin, so
 * every one of those URLs is reduced to a same-origin path by this one
 * function, on the server when the URL arrives and again in
 * bureau-client right before it navigates. Both sides MUST agree, which
 * is why the rule lives here and not in either consumer.
 *
 * Accepted input:
 *   - a root-relative path: `/b3/projects/abc?tab=board#top`
 *   - an absolute http(s) URL, as `window.location.href` reports it:
 *     `https://suite.example/b3/projects/abc`. Only the path, query and
 *     fragment are kept; the scheme and host are dropped, so the result
 *     always resolves against the receiving page's own origin.
 *
 * Everything else returns null: other schemes (`javascript:`, `data:`,
 * `vbscript:`, `blob:`, ...), protocol-relative `//host/...`, paths that
 * would turn protocol-relative once the origin is dropped
 * (`https://a//b`), backslashes, whitespace and control characters, and
 * anything longer than SUITE_NAV_PATH_MAX_LENGTH.
 */

/** Longest navigation URL accepted (matches the ring/summon body caps). */
export const SUITE_NAV_PATH_MAX_LENGTH = 2048;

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

const HTTP_URL = /^https?:\/\//i;

/**
 * Reduce a relayed navigation URL to a same-origin suite path, or null
 * when it is not one. See the module comment for the exact rule.
 */
export function toSuiteNavPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > SUITE_NAV_PATH_MAX_LENGTH) return null;
  if (hasForbiddenChar(raw)) return null;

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

  const path = parsed.pathname + parsed.search + parsed.hash;
  if (!path.startsWith('/') || path.startsWith('//')) return null;
  return path;
}
