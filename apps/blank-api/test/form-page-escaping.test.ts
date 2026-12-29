import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';

// ---------------------------------------------------------------------------
// The public form page (GET /forms/:slug) is server-rendered HTML on the
// suite origin. Every owner-supplied value must stay data: it may not end the
// inline <script> or <style> element, and the page ships a nonce-based
// Content-Security-Policy so only the scripts the renderer emits can run.
// ---------------------------------------------------------------------------

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    UPLOAD_MAX_FILE_SIZE: 10 * 1024 * 1024,
  },
}));

const getFormBySlug = vi.fn();
vi.mock('../src/services/form.service.js', () => ({
  getFormBySlug: (...args: unknown[]) => getFormBySlug(...args),
}));
vi.mock('../src/services/submission.service.js', () => ({}));
vi.mock('../src/services/routing.service.js', () => ({ processRoutingRules: vi.fn() }));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));
vi.mock('../src/lib/bolt-enrich.js', () => ({ enrichSubmission: vi.fn(), loadOrg: vi.fn() }));
vi.mock('../src/lib/storage.js', () => ({ uploadFile: vi.fn(), buildBlankStorageKey: vi.fn() }));

const { renderFormHtml, formPageCsp } = await import('../src/lib/form-renderer.js');
const { default: publicRoutes } = await import('../src/routes/public.routes.js');

const MARKUP = '</script><script>window.__marker=1</script>';

function baseField(overrides: Record<string, unknown> = {}) {
  return {
    id: 'fld1',
    field_key: 'q1',
    label: 'Question',
    description: null,
    placeholder: null,
    field_type: 'short_text',
    required: false,
    min_length: null,
    max_length: null,
    min_value: null,
    max_value: null,
    regex_pattern: null,
    options: null,
    scale_min: null,
    scale_max: null,
    scale_min_label: null,
    scale_max_label: null,
    allowed_file_types: null,
    max_file_size_mb: null,
    sort_order: 0,
    page_number: 1,
    column_span: 1,
    default_value: null,
    ...overrides,
  };
}

function baseForm(overrides: Record<string, unknown> = {}) {
  return {
    id: 'f1',
    name: 'Survey',
    description: null,
    slug: 'survey',
    header_image_url: null,
    theme_color: '#3b82f6',
    custom_css: null,
    confirmation_type: 'message',
    confirmation_message: null,
    confirmation_redirect_url: null,
    captcha_enabled: false,
    shuffle_fields: false,
    accept_responses: true,
    organization_id: 'org1',
    fields: [baseField()],
    ...overrides,
  } as any;
}

function scriptOpenCount(html: string) {
  return (html.match(/<script\b/gi) ?? []).length;
}

/** Body of the renderer's own inline script (the last <script> on the page). */
function inlineScriptBody(html: string): string {
  const open = html.lastIndexOf('<script');
  const start = html.indexOf('>', open) + 1;
  const end = html.indexOf('</script>', start);
  return html.slice(start, end);
}

/** Decode one `var NAME = <json>;` assignment from the inline script. */
function scriptValue(html: string, name: string): unknown {
  const body = inlineScriptBody(html);
  const m = body.match(new RegExp(`var ${name} = (.*);\\n`));
  if (!m) throw new Error(`no ${name} in inline script`);
  return JSON.parse(m[1]!);
}

describe('public form page keeps owner-supplied text as data', () => {
  it('a field label cannot end the inline script', () => {
    const clean = renderFormHtml(baseForm());
    const html = renderFormHtml(baseForm({ fields: [baseField({ label: MARKUP })] }));
    expect(html).not.toContain('</script><script>window.__marker=1');
    expect(scriptOpenCount(html)).toBe(scriptOpenCount(clean));
  });

  it('the confirmation message cannot end the inline script', () => {
    const clean = renderFormHtml(baseForm());
    const html = renderFormHtml(baseForm({ confirmation_message: MARKUP }));
    expect(html).not.toContain('</script><script>window.__marker=1');
    expect(scriptOpenCount(html)).toBe(scriptOpenCount(clean));
  });

  it('the redirect URL and field options cannot end the inline script', () => {
    const clean = renderFormHtml(baseForm());
    const html = renderFormHtml(
      baseForm({
        confirmation_redirect_url: `https://example.com/${MARKUP}`,
        fields: [baseField({ regex_pattern: MARKUP, min_value: MARKUP })],
      }),
    );
    expect(html).not.toContain('</script><script>window.__marker=1');
    expect(scriptOpenCount(html)).toBe(scriptOpenCount(clean));
  });

  it('U+2028 and U+2029 in a label are escaped inside the inline script', () => {
    const label = 'line\u2028sep\u2029para';
    const html = renderFormHtml(baseForm({ fields: [baseField({ label })] }));
    const body = inlineScriptBody(html);
    expect(body).not.toContain('\u2028');
    expect(body).not.toContain('\u2029');
    expect(() => new Function(body)).not.toThrow();
  });

  it('custom CSS cannot end the style element', () => {
    const html = renderFormHtml(
      baseForm({ custom_css: '.x { color: red; } </style><script>window.__marker=1</script>' }),
    );
    expect((html.match(/<\/style/gi) ?? []).length).toBe(1);
    expect(html).not.toContain('<script>window.__marker=1');
  });

  it('a theme color that is not a hex color falls back to the default', () => {
    const html = renderFormHtml(baseForm({ theme_color: 'red;}*{' }));
    expect(html).not.toContain('red;}*{');
    expect(html).toContain('--theme: #3b82f6;');
  });

  it('scale fields use no inline event handler attributes', () => {
    const html = renderFormHtml(baseForm({ fields: [baseField({ field_type: 'scale' })] }));
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  });

  it('every script element carries the nonce when one is given', () => {
    const prev = process.env.CAPTCHA_SITE_KEY;
    process.env.CAPTCHA_SITE_KEY = 'site-key';
    try {
      const html = renderFormHtml(baseForm({ captcha_enabled: true }), { nonce: 'abc123' });
      const tags = html.match(/<script\b[^>]*>/gi) ?? [];
      expect(tags.length).toBe(2);
      for (const tag of tags) expect(tag).toContain('nonce="abc123"');
    } finally {
      if (prev === undefined) delete process.env.CAPTCHA_SITE_KEY;
      else process.env.CAPTCHA_SITE_KEY = prev;
    }
  });
});

describe('public form page still renders ordinary forms correctly', () => {
  it('labels with quotes, ampersands and angle brackets round-trip unchanged', () => {
    const label = `Rate "R&D" <beta> it's \u2028 ok`;
    const message = 'Thanks & see you <soon>!';
    const html = renderFormHtml(
      baseForm({
        confirmation_message: message,
        confirmation_type: 'redirect',
        confirmation_redirect_url: 'https://example.com/thanks?a=1&b=2',
        fields: [baseField({ label, required: true, regex_pattern: '^[a-z]+$' })],
      }),
    );
    const fields = scriptValue(html, 'FIELDS') as Array<Record<string, unknown>>;
    expect(fields[0]!.label).toBe(label);
    expect(fields[0]!.pattern).toBe('^[a-z]+$');
    expect(scriptValue(html, 'CONFIRM_MSG')).toBe(message);
    expect(scriptValue(html, 'CONFIRM_URL')).toBe('https://example.com/thanks?a=1&b=2');
    expect(scriptValue(html, 'SLUG')).toBe('survey');
    // Visible label is HTML-escaped, not dropped.
    expect(html).toContain('Rate &quot;R&amp;D&quot; &lt;beta&gt; it&#39;s');
    expect(() => new Function(inlineScriptBody(html))).not.toThrow();
  });

  it('a valid hex theme color and benign custom CSS are kept', () => {
    const html = renderFormHtml(
      baseForm({ theme_color: '#10b981', custom_css: '.blank-title { content: "a > b"; color: #111; }' }),
    );
    expect(html).toContain('--theme: #10b981;');
    expect(html).toContain('.blank-title { content: "a > b"; color: #111; }');
  });

  it('scale fields still show the live value', () => {
    const html = renderFormHtml(
      baseForm({ fields: [baseField({ field_type: 'scale', field_key: 'score', scale_min: 1, scale_max: 5 })] }),
    );
    expect(html).toContain('id="score_val"');
    expect(html).toContain('data-value-target="score_val"');
    expect(inlineScriptBody(html)).toContain("getAttribute('data-value-target')");
  });

  it('the policy allows the nonce, same-origin requests and the CAPTCHA provider', () => {
    const csp = formPageCsp('n0nce');
    expect(csp).toContain("script-src 'nonce-n0nce' https://challenges.cloudflare.com");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain('frame-src https://challenges.cloudflare.com');
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
  });
});

describe('GET /forms/:slug response', () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    getFormBySlug.mockReset();
    app = Fastify();
    await app.register(publicRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('serves an open form with a per-request nonce matching its scripts', async () => {
    getFormBySlug.mockResolvedValue(baseForm({ fields: [baseField({ label: 'Your name' })] }));

    const a = await app.inject({ method: 'GET', url: '/forms/survey' });
    const b = await app.inject({ method: 'GET', url: '/forms/survey' });

    expect(a.statusCode).toBe(200);
    expect(a.headers['content-type']).toContain('text/html');
    expect(a.body).toContain('Your name');

    const csp = String(a.headers['content-security-policy'] ?? '');
    const nonce = csp.match(/'nonce-([^']+)'/)?.[1];
    expect(nonce).toBeTruthy();
    expect(a.body).toContain(`<script nonce="${nonce}">`);

    const nonceB = String(b.headers['content-security-policy'] ?? '').match(/'nonce-([^']+)'/)?.[1];
    expect(nonceB).toBeTruthy();
    expect(nonceB).not.toBe(nonce);
  });

  it('serves a closed form with its name and color kept as data', async () => {
    getFormBySlug.mockResolvedValue(
      baseForm({
        accept_responses: false,
        name: '</title></style><script>window.__marker=1</script>',
        theme_color: 'red;}*{',
      }),
    );

    const res = await app.inject({ method: 'GET', url: '/forms/survey' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('<script');
    expect(res.body).not.toContain('red;}*{');
    expect(res.body).toContain('This form is no longer accepting responses.');
    expect(String(res.headers['content-security-policy'] ?? '')).toContain("script-src 'none'");
  });

  it('a closed form with a normal name and color renders them', async () => {
    getFormBySlug.mockResolvedValue(
      baseForm({ accept_responses: false, name: 'Luau RSVP', theme_color: '#f59e0b' }),
    );
    const res = await app.inject({ method: 'GET', url: '/forms/survey' });
    expect(res.body).toContain('<h1>Luau RSVP</h1>');
    expect(res.body).toContain('background: #f59e0b;');
  });
});
