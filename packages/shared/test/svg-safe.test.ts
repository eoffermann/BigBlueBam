import { describe, it, expect } from 'vitest';
import { escapeXml, safeSvgColor, finiteNumber } from '../src/svg-safe.js';

describe('safeSvgColor', () => {
  it.each(['#fff', '#1e1e1e', '#11223344', 'transparent', 'red', 'rgb(1, 2, 3)', 'rgba(1,2,3,0.5)', 'hsl(120, 50%, 50%)'])(
    'keeps %s',
    (c) => {
      expect(safeSvgColor(c, '#000')).toBe(c);
    },
  );

  it.each([
    '"/><script>alert(1)</script><x a="',
    'url(#x)',
    'red;fill:blue',
    'rgb(1,2,3) " onload="x"',
    '#12345',
    '',
    42,
    null,
  ])('falls back for %s', (c) => {
    expect(safeSvgColor(c, '#000')).toBe('#000');
  });
});

describe('finiteNumber', () => {
  it('keeps finite numbers and replaces everything else', () => {
    expect(finiteNumber(3.5, 0)).toBe(3.5);
    expect(finiteNumber('5', 0)).toBe(0);
    expect(finiteNumber(Number.NaN, 1)).toBe(1);
    expect(finiteNumber(Number.POSITIVE_INFINITY, 1)).toBe(1);
  });
});

describe('escapeXml', () => {
  it('escapes markup and both quote styles', () => {
    expect(escapeXml(`<a b="c" d='e'>&`)).toBe('&lt;a b=&quot;c&quot; d=&apos;e&apos;&gt;&amp;');
  });
});
