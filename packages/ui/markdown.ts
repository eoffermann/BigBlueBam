/**
 * Canonical markdown-to-HTML converter for all BigBlueBam apps.
 *
 * Every frontend app imports this file via a Vite alias:
 *   '@bigbluebam/ui/markdown' -> '<root>/packages/ui/markdown.ts'
 *
 * Handles: **bold**, *italic*, `inline code`, ```code blocks```,
 * [links](url), ![images](url), ## headings, > quotes, - lists, newlines,
 * and optionally @mentions and PREFIX-123 task references (Banter).
 *
 * Safety model (both layers always apply when rendering into the DOM):
 *   1. markdownToHtml never emits raw HTML from the input: every character
 *      of the source is HTML-escaped (including both quote characters)
 *      before any markdown rule runs, and link/image URLs are kept only
 *      when they are http(s), mailto, tel or relative. Anything else is
 *      rendered as plain text.
 *   2. sanitizeHtml runs the result through DOMPurify with a strict URL
 *      allowlist, no inline styles and no form or embedding elements.
 *   Call sites render `sanitizeHtml(markdownToHtml(text))`.
 */

import DOMPurify from 'dompurify';

export interface MarkdownOptions {
  /** Highlight @handles (Banter). */
  mentions?: boolean;
  /** Link PREFIX-123 task references to /b3/tasks/ref/<REF> (Banter). */
  taskRefs?: boolean;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Markdown image and link syntax, matched on HTML-escaped text. The URL
 * capture stops at whitespace, '<', '>' and '"', none of which can occur in
 * an escaped URL, so a match never reaches into markup a previous rule
 * generated. Exported for the Brief converter, which shares the rule.
 */
export const MD_IMAGE = /!\[([^\]]*)\]\(\s*([^)\s<>"]+)\s*\)/g;
export const MD_LINK = /\[([^\]]+)\]\(\s*([^)\s<>"]+)\s*\)/g;

const ALLOWED_SCHEMES = /^(?:https?|mailto|tel):/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Return the (already HTML-escaped) URL when it is safe to put in href/src,
 * else null. Browsers ignore ASCII whitespace and control characters
 * inside a scheme, so those are removed before the scheme is inspected.
 */
export function safeMarkdownUrl(escapedUrl: string): string | null {
  const url = escapedUrl.trim();
  if (!url) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: browsers drop these characters inside a URL scheme, so the check must too
  const probe = url.replace(/[\u0000-\u0020\u007f-\u009f]/g, '');
  if (HAS_SCHEME.test(probe)) return ALLOWED_SCHEMES.test(probe) ? url : null;
  return url;
}

/**
 * Apply `fn` to text outside tags, skipping text inside <a>, <code> and
 * <pre> so mention/task-ref rewriting never lands inside an attribute,
 * a link or code.
 */
function mapPlainText(html: string, fn: (text: string) => string): string {
  let skipDepth = 0;
  return html
    .split(/(<[^>]*>)/g)
    .map((seg, i) => {
      if (i % 2 === 1) {
        if (/^<(a|code|pre)\b/i.test(seg)) skipDepth++;
        else if (/^<\/(a|code|pre)>/i.test(seg)) skipDepth = Math.max(0, skipDepth - 1);
        return seg;
      }
      return skipDepth === 0 ? fn(seg) : seg;
    })
    .join('');
}

export function markdownToHtml(md: string, options: MarkdownOptions = {}): string {
  if (!md) return '';

  // Escape HTML first: no markup from the source survives.
  let html = escapeHtml(md);

  // Code blocks (``` ... ```) - must come before inline transformations
  html = html.replace(/```([\s\S]*?)```/g, (_match, code: string) => {
    return `<pre class="rich-text-code-block"><code>${code.trim()}</code></pre>`;
  });

  // Inline code
  html = html.replace(/`([^`\n]+)`/g, '<code class="rich-text-inline-code">$1</code>');

  // Images: ![alt](url). The URL capture excludes whitespace, '<', '>' and
  // '"' so it can never take in markup that an earlier rule generated.
  html = html.replace(MD_IMAGE, (_m, alt: string, rawUrl: string) => {
    const url = safeMarkdownUrl(rawUrl);
    if (!url) return alt;
    return `<a href="${url}" target="_blank" rel="noopener noreferrer"><img src="${url}" alt="${alt}" class="rich-text-image" /></a>`;
  });

  // Links: [text](url). Same URL capture as images.
  html = html.replace(MD_LINK, (_m, text: string, rawUrl: string) => {
    const url = safeMarkdownUrl(rawUrl);
    if (!url) return text;
    return `<a href="${url}" target="_blank" rel="noopener noreferrer" class="rich-text-link">${text}</a>`;
  });

  // Bold: **text**
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

  // Italic: *text* (but not inside words with **)
  html = html.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>');

  if (options.mentions) {
    // Match the handle charset the composer inserts (slugified display_name:
    // lower-case + digits + '-', plus '.'/'_' for dotted/email localpart
    // handles), so a multi-word handle like @jonas-grumby highlights whole.
    html = mapPlainText(html, (t) =>
      t.replace(/@([a-zA-Z0-9_.-]+)/g, '<span class="mention-highlight">@$1</span>'),
    );
  }

  if (options.taskRefs) {
    // Bam task references: PREFIX-123 -> /b3/tasks/ref/<REF>. Works with any
    // project prefix (matches the tasks.human_id format, prefixes uppercase).
    html = mapPlainText(html, (t) =>
      t.replace(/\b([A-Z]{2,10})-(\d+)\b/g, (_m, prefix: string, num: string) => {
        const ref = `${prefix}-${num}`;
        return `<a href="/b3/tasks/ref/${ref}" class="rich-text-link task-reference" title="View task ${ref}">${ref}</a>`;
      }),
    );
  }

  // Process line-by-line for headings, blockquotes, and lists
  const lines = html.split('\n');
  const processed: string[] = [];
  let inList = false;
  let inQuote = false;
  // The HTML-escape pass above turned a leading markdown `>` into `&gt;`, so we
  // match that here. Consecutive quote lines fold into one <blockquote>.
  const closeQuote = () => {
    if (inQuote) {
      processed.push('</blockquote>');
      inQuote = false;
    }
  };

  for (const line of lines) {
    // Blockquote: `> text` (escaped to `&gt; text`)
    if (/^\s*&gt;\s?/.test(line)) {
      if (inList) {
        processed.push('</ul>');
        inList = false;
      }
      if (!inQuote) {
        processed.push('<blockquote class="rich-text-blockquote">');
        inQuote = true;
      }
      processed.push(line.replace(/^\s*&gt;\s?/, ''));
      continue;
    }

    // Headings: ## text - generate id for anchor linking
    if (/^#{1,6}\s/.test(line)) {
      closeQuote();
      if (inList) {
        processed.push('</ul>');
        inList = false;
      }
      const level = line.match(/^(#+)/)?.[1]?.length ?? 2;
      const text = line.replace(/^#+\s*/, '');
      const id = text
        .toLowerCase()
        .replace(/<[^>]+>/g, '')
        .replace(/&[a-z0-9#]+;/g, '')
        .replace(/[^\w\s-]/g, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
      processed.push(`<h${level} id="${id}" class="rich-text-heading">${text}</h${level}>`);
      continue;
    }

    // Unordered list: - item
    if (/^\s*[-*]\s/.test(line)) {
      closeQuote();
      if (!inList) {
        processed.push('<ul class="rich-text-list">');
        inList = true;
      }
      const text = line.replace(/^\s*[-*]\s/, '');
      processed.push(`<li>${text}</li>`);
      continue;
    }

    // Close list if we hit a non-list line
    if (inList) {
      processed.push('</ul>');
      inList = false;
    }

    // Empty line = paragraph break (also ends a blockquote)
    if (line.trim() === '') {
      closeQuote();
      processed.push('<br />');
    } else {
      closeQuote();
      processed.push(line);
    }
  }

  if (inList) {
    processed.push('</ul>');
  }
  closeQuote();

  html = processed.join('\n');

  // Convert remaining single newlines to <br> (except after block elements)
  html = html.replace(
    /(?<!<\/(?:pre|ul|li|h[1-6]|blockquote|br\s?\/)>)(?<!<blockquote class="rich-text-blockquote">)\n(?!<(?:pre|ul|li|h[1-6]|blockquote|\/blockquote|br))/g,
    '<br />',
  );

  return html;
}

// ---------------------------------------------------------------------------
// Sanitizer
// ---------------------------------------------------------------------------

const SANITIZE_CONFIG = {
  // http(s), mailto, tel, or a scheme-less (relative) URL. Same set as
  // safeMarkdownUrl above; DOMPurify enforces it on every href/src.
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
  ADD_ATTR: ['target'],
  FORBID_TAGS: [
    'style',
    'link',
    'meta',
    'base',
    'form',
    'input',
    'button',
    'textarea',
    'select',
    'option',
    'iframe',
    'object',
    'embed',
  ],
  FORBID_ATTR: ['style'],
};

type Purifier = typeof DOMPurify;
let purifier: Purifier | null = null;

/**
 * A private DOMPurify instance, so the hook below does not change how any
 * other code that uses DOMPurify behaves.
 */
function getPurifier(): Purifier {
  if (purifier) return purifier;
  const instance: Purifier = typeof window !== 'undefined' ? DOMPurify(window) : DOMPurify;
  if (typeof instance.addHook === 'function') {
    // Any link that opens a new tab gets rel="noopener noreferrer".
    instance.addHook('afterSanitizeAttributes', (node) => {
      if (node.nodeName === 'A' && (node as Element).getAttribute('target')) {
        (node as Element).setAttribute('target', '_blank');
        (node as Element).setAttribute('rel', 'noopener noreferrer');
      }
    });
  }
  purifier = instance;
  return instance;
}

/**
 * Sanitize HTML with DOMPurify: no scripts or event handlers, no inline
 * styles, no form or embedding elements, and only http(s)/mailto/tel or
 * relative URLs in attributes.
 */
export function sanitizeHtml(html: string): string {
  return getPurifier().sanitize(html, SANITIZE_CONFIG) as string;
}

const DOCUMENT_SANITIZE_CONFIG = {
  ALLOWED_URI_REGEXP: SANITIZE_CONFIG.ALLOWED_URI_REGEXP,
  ADD_ATTR: ['target'],
  // Rich documents (Brief) keep inline style attributes (text alignment,
  // highlight colors) and task-list checkboxes, but never style sheets,
  // document-level elements, forms or embeds.
  FORBID_TAGS: [
    'style',
    'link',
    'meta',
    'base',
    'form',
    'button',
    'textarea',
    'select',
    'option',
    'iframe',
    'object',
    'embed',
  ],
};

/**
 * Sanitize rich-document HTML (editor output such as a Brief snapshot)
 * with DOMPurify: no scripts or event handlers, no <style>, <link>,
 * <meta> or <base> elements, no forms or embeds, and only
 * http(s)/mailto/tel or relative URLs in attributes.
 */
export function sanitizeDocumentHtml(html: string): string {
  return getPurifier().sanitize(html, DOCUMENT_SANITIZE_CONFIG) as string;
}
