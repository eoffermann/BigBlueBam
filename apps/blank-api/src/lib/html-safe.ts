/**
 * Encoders for server-rendered HTML pages (the public form page and the
 * closed-form page). Each helper targets one HTML context; use the one that
 * matches where the value lands.
 *
 * - escapeHtml: element text and double- or single-quoted attribute values.
 * - jsonForInlineScript: a value written into an inline <script> as a JS
 *   literal. The output is valid JSON and valid JS, and contains no "<", ">",
 *   "&", U+2028 or U+2029, so it can never end the script element or open an
 *   HTML comment inside it.
 * - cssForStyleElement: owner CSS written into an inline <style>. "<" is
 *   replaced by its CSS escape so the text can never contain "</style".
 * - safeHexColor: a theme color written into CSS. Anything that is not a
 *   #rgb or #rrggbb hex color becomes the fallback.
 */

export function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function jsonForInlineScript(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) return 'null';
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function cssForStyleElement(css: string): string {
  // "\3c " is the CSS escape for "<". Inside a CSS string it still renders as
  // "<"; outside a string "<" has no meaning in CSS anyway.
  return String(css).replace(/</g, '\\3c ');
}

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export function safeHexColor(color: string | null | undefined, fallback: string): string {
  return typeof color === 'string' && HEX_COLOR_RE.test(color) ? color : fallback;
}
