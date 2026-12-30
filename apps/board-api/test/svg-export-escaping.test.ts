import { describe, it, expect } from 'vitest';
import { sceneToSvg } from '../src/services/export.service.js';

// The SVG export interpolates user-authored scene values (colors, points,
// text) into markup. A value must never be able to add elements or
// attributes; ordinary colors and coordinates still render as before.

const QUOTE_BREAKING_VALUE = '"/><script>window.__marker=1</script><x a="';

function scene(el: Record<string, unknown>) {
  return { elements: [{ id: 'e1', x: 0, y: 0, width: 10, height: 10, ...el }], appState: {}, files: {} } as never;
}

describe('Board SVG export escaping', () => {
  for (const type of ['rectangle', 'diamond', 'ellipse', 'line', 'arrow', 'freedraw', 'text']) {
    it(`${type}: strokeColor cannot add a <script> element`, () => {
      const svg = sceneToSvg(
        scene({ type, strokeColor: QUOTE_BREAKING_VALUE, points: [[0, 0], [5, 5]], text: 'hi' }),
      );
      expect(svg).not.toMatch(/<script/i);
    });
  }

  for (const type of ['rectangle', 'diamond', 'ellipse']) {
    it(`${type}: backgroundColor cannot add a <script> element`, () => {
      expect(sceneToSvg(scene({ type, backgroundColor: QUOTE_BREAKING_VALUE }))).not.toMatch(/<script/i);
    });
  }

  it('non-numeric points cannot inject into the path data', () => {
    const svg = sceneToSvg(scene({ type: 'line', points: [[0, 0], [QUOTE_BREAKING_VALUE, 1]] }));
    expect(svg).not.toMatch(/<script/i);
    expect(svg).toContain('d="M 0 0 L 0 1"');
  });

  it('text content is escaped', () => {
    const svg = sceneToSvg(scene({ type: 'text', text: '<script>x</script>' }));
    expect(svg).not.toMatch(/<script/i);
    expect(svg).toContain('&lt;script&gt;x&lt;/script&gt;');
  });

  it('keeps ordinary hex, rgb and named colors', () => {
    const svg = sceneToSvg({
      elements: [
        { id: 'a', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, strokeColor: '#e03131', backgroundColor: 'transparent' },
        { id: 'b', type: 'ellipse', x: 20, y: 0, width: 10, height: 10, strokeColor: 'rgb(25, 113, 194)', backgroundColor: '#ffec99' },
      ],
      appState: {},
      files: {},
    } as never);
    expect(svg).toContain('stroke="#e03131"');
    expect(svg).toContain('fill="transparent"');
    expect(svg).toContain('stroke="rgb(25, 113, 194)"');
    expect(svg).toContain('fill="#ffec99"');
  });

  it('falls back to the default color for an invalid value', () => {
    const svg = sceneToSvg(scene({ type: 'rectangle', strokeColor: QUOTE_BREAKING_VALUE }));
    expect(svg).toContain('stroke="#1e1e1e"');
  });
});
