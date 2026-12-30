/**
 * Helpers for building SVG markup from user-authored scene data (Board
 * export and thumbnails). Every value that lands in the markup goes through
 * one of these: colors must match a strict color grammar, numbers must be
 * finite numbers, and text is XML-escaped.
 */

/** XML-escape text for element content or a double- or single-quoted attribute. */
export function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNC_COLOR = /^(?:rgba?|hsla?)\(\s*[0-9.]+%?\s*(?:,\s*[0-9.]+%?\s*){2}(?:,\s*[0-9.]+%?\s*)?\)$/i;
const NAMED_COLOR = /^[a-z]{3,20}$/i;

/**
 * Return `value` when it is a plain CSS color (hex, rgb()/rgba(), hsl()/hsla()
 * or a color keyword such as `transparent` or `red`), else `fallback`.
 */
export function safeSvgColor(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const v = value.trim();
  if (HEX_COLOR.test(v) || FUNC_COLOR.test(v) || NAMED_COLOR.test(v)) return v;
  return fallback;
}

/** Return `value` when it is a finite number, else `fallback`. */
export function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
