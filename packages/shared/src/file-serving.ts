/**
 * One rule for user-supplied file bytes, shared by every service that stores
 * or serves them (api /files/*, Bin raw, Bay guest media, Blank submission
 * files, Board exports, and the upload routes that write into the shared
 * bucket).
 *
 * Serving: user bytes live on the suite origin, so a stored type that a
 * browser can render as a document (HTML, SVG, XML) must never be shown
 * inline. Only a short allow-list of raster images, PDF, audio and video is
 * shown inline; everything else is a download. Every response also carries
 * `X-Content-Type-Options: nosniff` and a CSP that sandboxes the response, so
 * even a file that is rendered has no script and no access to the origin.
 *
 * Writing: upload routes parse the declared type with `normalizeUploadMime`,
 * which accepts only one well-formed media type and refuses the same
 * document types, before applying their own per-product allow-lists.
 */

/**
 * Split an object-store key into its path segments, or return null when it
 * is not a plain relative key: empty, longer than 1024 characters, with a
 * leading, trailing or doubled slash, a `.` or `..` segment, a backslash or
 * a control character. Every check on a client-supplied or requested key
 * (api /files, Bam task attachments, Banter message attachments, Blank
 * submission files) starts from this.
 */
export function splitObjectKey(key: unknown): string[] | null {
  if (typeof key !== 'string' || key.length === 0 || key.length > 1024) return null;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || c === 0x5c) return null;
  }
  const parts = key.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  return parts;
}

const TOKEN = "[a-z0-9][a-z0-9!#$&^_.+-]*";
const ESSENCE_RE = new RegExp(`^${TOKEN}/${TOKEN}$`);

/**
 * Parse a Content-Type value down to its lower-case `type/subtype` essence.
 * Returns null for anything that is not a single well-formed media type,
 * including values with quotes, commas or backslashes anywhere in them.
 */
export function mimeEssence(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  if (/["',\\]/.test(raw)) return null;
  const essence = raw.split(';')[0]!.trim().toLowerCase();
  if (essence.length === 0 || essence.length > 255) return null;
  if (!ESSENCE_RE.test(essence)) return null;
  return essence;
}

const SCRIPT_CAPABLE_EXACT = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'image/svg',
  'text/xml',
  'application/xml',
  'text/xsl',
  'application/xslt+xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'text/ecmascript',
  'application/ecmascript',
  'application/x-shockwave-flash',
  'multipart/x-mixed-replace',
  'text/x-component',
  'application/hta',
  'message/rfc822',
  'multipart/related',
  'application/x-mimearchive',
]);

/**
 * True when a browser could treat the type as an active document or script.
 * A value that does not parse as a single media type counts as unsafe.
 */
export function isScriptCapableMime(raw: string | null | undefined): boolean {
  const essence = mimeEssence(raw);
  if (!essence) return true;
  if (SCRIPT_CAPABLE_EXACT.has(essence)) return true;
  // Any XML-based document type (rss+xml, mathml+xml, vnd.*+xml, ...).
  if (essence.endsWith('+xml')) return true;
  return false;
}

/** Types that are shown inline (in a sandbox) rather than downloaded. */
export const INLINE_SAFE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/pjpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/apng',
  'application/pdf',
  'audio/mpeg',
  'audio/mp4',
  'audio/x-m4a',
  'audio/aac',
  'audio/ogg',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/webm',
  'audio/flac',
  'video/mp4',
  'video/webm',
  'video/ogg',
  'video/quicktime',
]);

export function isInlineSafeMime(raw: string | null | undefined): boolean {
  const essence = mimeEssence(raw);
  return essence !== null && INLINE_SAFE_MIME_TYPES.has(essence);
}

/**
 * Validate a declared upload type. Returns the normalized essence when the
 * type is well-formed and not a document type a browser could run, else
 * null. Callers still apply their own allow-list to the returned value.
 */
export function normalizeUploadMime(raw: string | null | undefined): string | null {
  const essence = mimeEssence(raw);
  if (!essence) return null;
  if (isScriptCapableMime(essence)) return null;
  return essence;
}

/**
 * CSP for every served user file: no script, no plugins, no forms, and the
 * document sandboxed away from the suite origin. img-src / media-src let a
 * browser's built-in viewer show an image or play a video opened directly.
 */
export const USER_CONTENT_CSP =
  "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";

/**
 * CSP for an inline PDF. Browsers refuse to render a PDF in a sandboxed
 * document (Chrome's viewer is blocked by `sandbox`), so the PDF keeps the
 * viewer but loses every script, form and base-URI capability of the page.
 */
export const USER_CONTENT_PDF_CSP = "script-src 'none'; object-src 'self'; base-uri 'none'; form-action 'none'";

function asciiFilename(name: string): string {
  const cleaned = name
    .replace(/[\r\n"\\]/g, '')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/[;]/g, '_')
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 200) : 'download';
}

function encodeRfc5987(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Build a Content-Disposition value with a safe ASCII name plus an RFC 5987 UTF-8 name. */
export function contentDisposition(kind: 'inline' | 'attachment', filename?: string | null): string {
  if (!filename) return kind;
  const base = filename.replace(/[\r\n]/g, '').slice(0, 200);
  const ascii = asciiFilename(base);
  const encoded = encodeRfc5987(base);
  return ascii === base
    ? `${kind}; filename="${ascii}"`
    : `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export interface UserContentHeaderOptions {
  /** The stored or declared Content-Type of the bytes. */
  contentType: string | null | undefined;
  /** Name offered to the browser for the download / tab title. */
  filename?: string | null;
  /** Ask for a download even when the type could be shown inline. */
  forceDownload?: boolean;
}

// A type alias (not an interface) so it is assignable to header maps such as
// Fastify's reply.headers() argument.
export type UserContentHeaders = {
  'Content-Type': string;
  'Content-Disposition': string;
  'X-Content-Type-Options': 'nosniff';
  'Content-Security-Policy': string;
};

/**
 * The headers every route that serves user-supplied bytes must send.
 *
 * - Inline-safe types (raster images, PDF, audio, video) are shown inline.
 * - Every other type is sent as an attachment. SVG keeps its own type so an
 *   `<img>` tag can still render it (image rendering never runs script);
 *   other document types and anything malformed become
 *   `application/octet-stream`.
 * - Every response gets nosniff and a sandboxing CSP.
 */
export function userContentHeaders(opts: UserContentHeaderOptions): UserContentHeaders {
  const essence = mimeEssence(opts.contentType);
  const inline = !opts.forceDownload && essence !== null && INLINE_SAFE_MIME_TYPES.has(essence);

  let servedType: string;
  if (essence === null) {
    servedType = 'application/octet-stream';
  } else if (essence === 'image/svg+xml') {
    servedType = essence;
  } else if (isScriptCapableMime(essence)) {
    servedType = 'application/octet-stream';
  } else {
    servedType = essence;
  }

  return {
    'Content-Type': servedType,
    'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', opts.filename),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy':
      inline && essence === 'application/pdf' ? USER_CONTENT_PDF_CSP : USER_CONTENT_CSP,
  };
}
