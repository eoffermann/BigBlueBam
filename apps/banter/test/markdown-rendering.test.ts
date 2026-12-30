import { describe, it, expect } from 'vitest';
import { markdownToHtml as banterMd, sanitizeHtml as banterSanitize } from '../src/lib/markdown';
import { markdownToHtml as beaconMd, sanitizeHtml as beaconSanitize } from '../../beacon/src/lib/markdown';
import { markdownToHtml as helpdeskMd, sanitizeHtml as helpdeskSanitize } from '../../helpdesk/src/lib/markdown';
import { markdownToHtml as bamMd, sanitizeHtml as bamSanitize } from '../../frontend/src/lib/markdown';
import { markdownToHtml as blueprintMd, sanitizeHtml as blueprintSanitize } from '../../blueprint/src/lib/markdown';

// Banter messages, Beacon entries, Helpdesk tickets/messages, Bam task
// descriptions, comments and epics, and Blueprint node descriptions and
// comments are rendered with sanitizeHtml(markdownToHtml(text)) into the
// DOM. Whatever the author writes, the result carries no script, event
// handler, injected attribute or non-http(s) URL; ordinary markdown still
// renders.

const renderers = [
  ['banter', banterMd, banterSanitize],
  ['beacon', beaconMd, beaconSanitize],
  ['helpdesk', helpdeskMd, helpdeskSanitize],
  ['bam', bamMd, bamSanitize],
  ['blueprint', blueprintMd, blueprintSanitize],
] as const;

const HOSTILE = [
  `![a](x"/onerror="location='javascript:window.__marker=1'")`,
  `![a](x'/onerror='window.__marker=1')`,
  '<img src=x onerror="window.__marker=1">',
  '<script>window.__marker=1</script>',
  '[click](javascript:window.__marker=1)',
  '[click](JaVaScRiPt:window.__marker=1)',
  '[click](java\tscript:window.__marker=1)',
  '[click](data:text/html;base64,PHNjcmlwdD4=)',
  '![a](javascript:window.__marker=1)',
  '![a](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)',
  '<a href="javascript:alert(1)">x</a>',
  '<div style="position:fixed;inset:0">overlay</div>',
];

function render(md: (s: string) => string, sanitize: (s: string) => string, text: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = sanitize(md(text));
  return host;
}

function problems(host: HTMLElement): string[] {
  const out: string[] = [];
  for (const el of Array.from(host.querySelectorAll('*'))) {
    if (['SCRIPT', 'IFRAME', 'OBJECT', 'EMBED', 'STYLE', 'FORM'].includes(el.tagName)) out.push(el.outerHTML);
    for (const a of Array.from(el.attributes)) {
      const name = a.name.toLowerCase();
      if (name.startsWith('on') || name === 'style') out.push(el.outerHTML);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: browsers drop these characters inside a URL scheme
      const scheme = a.value.replace(/[\u0000-\u0020]/g, '');
      if ((name === 'href' || name === 'src') && /^(?:javascript|data|vbscript):/i.test(scheme)) {
        out.push(el.outerHTML);
      }
    }
  }
  return out;
}

describe('markdown rendering in Banter, Beacon, Helpdesk, Bam and Blueprint', () => {
  for (const [name, md, sanitize] of renderers) {
    describe(name, () => {
      for (const text of HOSTILE) {
        it(`renders ${JSON.stringify(text)} without active content`, () => {
          expect(problems(render(md, sanitize, text))).toEqual([]);
        });
      }

      it('markdownToHtml alone never emits an event-handler attribute', () => {
        const host = document.createElement('div');
        host.innerHTML = md(HOSTILE[0]!);
        const withHandler = Array.from(host.querySelectorAll('*')).filter((el) =>
          Array.from(el.attributes).some((a) => a.name.toLowerCase().startsWith('on')),
        );
        expect(withHandler).toEqual([]);
      });

      it('never lets a quote in a link or image URL add an attribute', () => {
        for (const text of ['![a](x" class="injected)', '[a](x" class="injected)', "![a](x' class='injected)"]) {
          expect(render(md, sanitize, text).querySelector('.injected')).toBeNull();
        }
      });

      it('keeps link and image URLs well-formed when a link URL contains an image', () => {
        const host = render(md, sanitize, '[t](http://a.example ![x](http://b.example/p.png) z)');
        for (const el of Array.from(host.querySelectorAll('[href], [src]'))) {
          const value = el.getAttribute('href') ?? el.getAttribute('src') ?? '';
          expect(value).not.toMatch(/[\s<>"]/);
        }
        expect(host.querySelector('img')?.getAttribute('src')).toBe('http://b.example/p.png');
      });

      it('shows raw HTML as text', () => {
        const host = render(md, sanitize, '<b>not bold</b>');
        expect(host.querySelector('b')).toBeNull();
        expect(host.textContent).toContain('<b>not bold</b>');
      });

      it('renders links, images, emphasis, code and lists', () => {
        const host = render(
          md,
          sanitize,
          '**bold** and *it* and `code`\n\n[site](https://example.com/a?b=1&c=2) ![pic](https://example.com/p.png) [rel](/b3/tasks)\n\n- one\n- two\n\n> quoted',
        );
        expect(host.querySelector('strong')?.textContent).toBe('bold');
        expect(host.querySelector('em')?.textContent).toBe('it');
        expect(host.querySelector('code')?.textContent).toBe('code');
        const link = host.querySelector('a.rich-text-link') as HTMLAnchorElement;
        expect(link.getAttribute('href')).toBe('https://example.com/a?b=1&c=2');
        expect(link.getAttribute('target')).toBe('_blank');
        expect(link.getAttribute('rel')).toBe('noopener noreferrer');
        expect(host.querySelector('img')?.getAttribute('src')).toBe('https://example.com/p.png');
        expect(Array.from(host.querySelectorAll('a')).some((a) => a.getAttribute('href') === '/b3/tasks')).toBe(true);
        expect(host.querySelectorAll('li')).toHaveLength(2);
        expect(host.querySelector('blockquote')?.textContent).toContain('quoted');
      });

      it('keeps mailto links', () => {
        const host = render(md, sanitize, '[mail](mailto:help@example.com)');
        expect(host.querySelector('a')?.getAttribute('href')).toBe('mailto:help@example.com');
      });
    });
  }

  it('banter highlights @mentions and links task references outside links and code', () => {
    const host = render(banterMd, banterSanitize, 'hey @jonas-grumby see MAGE-38 and `FRND-7` [mail](mailto:a@b.co)');
    expect(host.querySelector('.mention-highlight')?.textContent).toBe('@jonas-grumby');
    const ref = host.querySelector('a.task-reference') as HTMLAnchorElement;
    expect(ref.getAttribute('href')).toBe('/b3/tasks/ref/MAGE-38');
    expect(host.querySelectorAll('a.task-reference')).toHaveLength(1);
    expect(host.querySelector('code')?.textContent).toBe('FRND-7');
    const mail = Array.from(host.querySelectorAll('a')).find((a) => a.textContent === 'mail');
    expect(mail?.getAttribute('href')).toBe('mailto:a@b.co');
  });
});
