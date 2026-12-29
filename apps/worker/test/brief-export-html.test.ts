import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/utils/db.js', () => ({ getDb: vi.fn() }));
vi.mock('../src/utils/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));

const { generateHtml } = await import('../src/jobs/brief-export.job.js');

function doc(overrides: Record<string, unknown> = {}) {
  return {
    id: 'd1',
    org_id: 'o1',
    title: 'Notes',
    slug: 'notes',
    plain_text: null,
    html_snapshot: null,
    ...overrides,
  } as any;
}

describe('brief export HTML', () => {
  it('escapes plain text when there is no HTML snapshot', () => {
    const html = generateHtml(doc({ plain_text: '<img src=x onerror=alert(1)> & more' }));
    expect(html).not.toContain('<img');
    expect(html).toContain('<p>&lt;img src=x onerror=alert(1)&gt; &amp; more</p>');
  });

  it('escapes the title', () => {
    const html = generateHtml(doc({ title: '</title><script>x()</script>' }));
    expect(html).not.toContain('<script>');
  });

  it('keeps the sanitized HTML snapshot as the body', () => {
    const html = generateHtml(
      doc({ title: "Q3 \"plan\" & it's", html_snapshot: '<h2>Goals</h2><p>Ship it</p>' }),
    );
    expect(html).toContain('<h2>Goals</h2><p>Ship it</p>');
    expect(html).toContain('<h1>Q3 &quot;plan&quot; &amp; it&#39;s</h1>');
  });
});
