// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { sanitizeDocumentHtml } from '@bigbluebam/ui/markdown';
import { markdownToHtml } from '../src/lib/markdown';

// The Brief detail page renders markdownToHtml(doc.plain_text) before the
// Yjs room syncs, and the editor loads the same HTML. plain_text is stored
// as written by any editor of the document, so markup in it must come out
// as text; ordinary Brief markdown still renders.

function activeElements(html: string) {
  const host = document.createElement('div');
  host.innerHTML = html;
  return Array.from(host.querySelectorAll('*')).filter(
    (el) =>
      el.tagName === 'SCRIPT' ||
      el.tagName === 'IFRAME' ||
      Array.from(el.attributes).some(
        (a) =>
          a.name.toLowerCase().startsWith('on') ||
          ((a.name === 'href' || a.name === 'src') && /^\s*javascript:/i.test(a.value)),
      ),
  );
}

function dom(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  return host;
}

describe('Brief markdownToHtml treats plain_text as text', () => {
  for (const text of [
    'Hello\n\n<img src=x onerror="window.__marker=1">',
    '<script>window.__marker=1</script>',
    '# Title <svg onload="window.__marker=1">',
    '- item <iframe src="javascript:alert(1)"></iframe>',
    '[x](javascript:window.__marker=1)',
    '![x](x" onerror="window.__marker=1)',
    '<u onmouseover="window.__marker=1">u</u>',
  ]) {
    it(`emits no active element for ${JSON.stringify(text)}`, () => {
      expect(activeElements(markdownToHtml(text)).map((el) => el.outerHTML)).toEqual([]);
    });
  }

  it('shows literal <pre><code> markup in plain_text as text', () => {
    const text =
      'hi\n<pre><code><style>body{display:none}</style><a href="https://example.com/x">click</a><img src="https://example.com/p.png"></code></pre>';
    const host = dom(markdownToHtml(text));
    expect(host.querySelector('style')).toBeNull();
    expect(host.querySelector('a')).toBeNull();
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('pre')).toBeNull();
    expect(host.textContent).toContain('<style>body{display:none}</style>');
  });

  it('keeps a fenced block that contains literal <pre><code> markup as code text', () => {
    const host = dom(markdownToHtml('```\n<pre><code><style>x{}</style></code></pre>\n```\nafter'));
    expect(host.querySelector('style')).toBeNull();
    expect(host.querySelectorAll('pre')).toHaveLength(1);
    expect(host.querySelector('pre code')?.textContent).toBe('<pre><code><style>x{}</style></code></pre>');
    expect(host.textContent).toContain('after');
  });

  it('does not treat a NUL character in plain_text as a code-block placeholder', () => {
    const host = dom(markdownToHtml('```\ncode\n```\n\u00000\u0000 tail'));
    expect(host.querySelectorAll('pre')).toHaveLength(1);
    expect(host.textContent).toContain('0 tail');
  });

  it('keeps link and image URLs well-formed when a link URL contains an image', () => {
    const host = dom(markdownToHtml('[t](http://a.example ![x](http://b.example/p.png) z)'));
    for (const el of Array.from(host.querySelectorAll('[href], [src]'))) {
      expect(el.getAttribute('href') ?? el.getAttribute('src') ?? '').not.toMatch(/[\s<>"]/);
    }
    expect(host.querySelector('img')?.getAttribute('src')).toBe('http://b.example/p.png');
  });

  it('shows raw markup as text', () => {
    const host = dom(markdownToHtml('a <b>b</b> c'));
    expect(host.querySelector('b')).toBeNull();
    expect(host.textContent).toContain('a <b>b</b> c');
  });

  it('renders headings, emphasis, links, quotes, task lists, underline and code', () => {
    const host = dom(
      markdownToHtml(
        '# Heading\n\n**bold** *it* ~~gone~~ ==mark== <u>under</u>\n\n> quoted\n\n- [x] done\n- [ ] todo\n\n[site](https://example.com/x) ![pic](/files/p.png)\n\n```js\nconst a = "<b>";\n```',
      ),
    );
    expect(host.querySelector('h1')?.textContent).toBe('Heading');
    expect(host.querySelector('strong')?.textContent).toBe('bold');
    expect(host.querySelector('em')?.textContent).toBe('it');
    expect(host.querySelector('s')?.textContent).toBe('gone');
    expect(host.querySelector('mark')?.textContent).toBe('mark');
    expect(host.querySelector('u')?.textContent).toBe('under');
    expect(host.querySelector('blockquote')?.textContent).toContain('quoted');
    const items = host.querySelectorAll('li[data-type="taskItem"]');
    expect(items).toHaveLength(2);
    expect(items[0]!.getAttribute('data-checked')).toBe('true');
    expect(host.querySelector('a')?.getAttribute('href')).toBe('https://example.com/x');
    expect(host.querySelector('img')?.getAttribute('src')).toBe('/files/p.png');
    expect(host.querySelector('pre code')?.textContent).toBe('const a = "<b>";');
  });
});

describe('sanitizeDocumentHtml (Brief snapshots and plain_text output)', () => {
  it('removes style, link, meta and base elements', () => {
    const host = dom(
      sanitizeDocumentHtml(
        '<p>keep</p><style>body{display:none}</style><link rel="stylesheet" href="https://example.com/s.css"><meta http-equiv="refresh" content="0;url=https://example.com/"><base href="https://example.com/">',
      ),
    );
    expect(host.querySelector('style, link, meta, base')).toBeNull();
    expect(host.querySelector('p')?.textContent).toBe('keep');
  });

  it('keeps the inline text-align and highlight styles the editor writes', () => {
    const host = dom(sanitizeDocumentHtml('<p style="text-align: center">c</p><mark style="background-color: #ff0">m</mark>'));
    expect(host.querySelector('p')?.getAttribute('style')).toContain('text-align');
    expect(host.querySelector('mark')?.getAttribute('style')).toContain('background-color');
  });
});
