import TurndownService from 'turndown';
import { MD_IMAGE, MD_LINK, safeMarkdownUrl, sanitizeDocumentHtml } from '@bigbluebam/ui/markdown';

// ----- HTML to Markdown (for saving to backend) -----

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  hr: '---',
  emDelimiter: '*',
  strongDelimiter: '**',
});

// Task list items
turndown.addRule('taskItem', {
  filter: (node) =>
    node.nodeName === 'LI' && node.getAttribute('data-type') === 'taskItem',
  replacement: (content, node) => {
    const checked = (node as Element).getAttribute('data-checked') === 'true';
    return `${checked ? '- [x]' : '- [ ]'} ${content.trim()}\n`;
  },
});

// Task list wrapper — skip the <ul> wrapper to let items handle themselves
turndown.addRule('taskList', {
  filter: (node) =>
    node.nodeName === 'UL' && node.getAttribute('data-type') === 'taskList',
  replacement: (content) => `\n${content}\n`,
});

// Table support
turndown.addRule('tableCell', {
  filter: ['td', 'th'],
  replacement: (content) => ` ${content.trim()} |`,
});

turndown.addRule('tableRow', {
  filter: 'tr',
  replacement: (content) => `|${content}\n`,
});

turndown.addRule('tableHead', {
  filter: 'thead',
  replacement: (content) => {
    // Count cells to build separator row
    const cols = (content.match(/\|/g) || []).length - 1;
    const separator = `|${' --- |'.repeat(cols)}\n`;
    return `${content}${separator}`;
  },
});

turndown.addRule('tableBody', {
  filter: 'tbody',
  replacement: (content) => content,
});

turndown.addRule('table', {
  filter: 'table',
  replacement: (content) => `\n${content}\n`,
});

// Highlight / mark
turndown.addRule('highlight', {
  filter: 'mark',
  replacement: (content) => `==${content}==`,
});

// Underline — there's no standard Markdown for underline, use HTML
turndown.addRule('underline', {
  filter: 'u',
  replacement: (content) => `<u>${content}</u>`,
});

export function htmlToMarkdown(html: string): string {
  if (!html || html === '<p></p>') return '';
  return turndown.turndown(html);
}

// ----- Markdown to HTML (for loading into Tiptap) -----

/**
 * Convert stored Brief markdown (plain_text) to HTML for the editor and the
 * read-only view.
 *
 * The source is treated as text: the whole source is HTML-escaped before
 * any markdown rule runs, fenced code included (the one exception is the
 * <u>...</u> pair htmlToMarkdown emits for underline, restored as a bare
 * tag outside code), link and image URLs are kept only when they are
 * http(s), mailto, tel or relative, and the result goes through the
 * DOMPurify document sanitizer. So raw markup in plain_text is shown as
 * text, never run.
 *
 * Fenced code blocks are swapped out for placeholder tokens while the
 * inline rules run. A token is wrapped in NUL characters, which are
 * removed from the source first, so no input can produce one.
 */
export function markdownToHtml(markdown: string): string {
  if (!markdown) return '';

  // biome-ignore lint/suspicious/noControlCharactersInRegex: NUL is reserved for the code-block placeholder tokens below
  const escaped = escapeHtml(markdown.replace(/\u0000/g, ''));

  // Code blocks (fenced), matched on the escaped text so the body is
  // already escaped. Each one is set aside behind a placeholder token.
  const codeBlocks: string[] = [];
  const withTokens = escaped.replace(/```(\w*)\n([\s\S]*?)```/g, (_match, lang: string, code: string) => {
    const langAttr = lang ? ` class="language-${lang}"` : '';
    codeBlocks.push(`<pre><code${langAttr}>${code.trimEnd()}</code></pre>`);
    return `\u0000${codeBlocks.length - 1}\u0000`;
  });

  // Odd indices are placeholder numbers; even indices are text.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: see above
  const parts = withTokens.split(/\u0000(\d+)\u0000/g);

  const html = parts
    .map((part, i) => {
      if (i % 2 === 1) return codeBlocks[Number(part)] ?? '';
      return convertInlineMd(restoreUnderline(part));
    })
    .join('');

  return sanitizeDocumentHtml(html);
}

/** Undo the escape for the exact <u> and </u> tags htmlToMarkdown writes. */
function restoreUnderline(escaped: string): string {
  return escaped.replace(/&lt;u&gt;/g, '<u>').replace(/&lt;\/u&gt;/g, '</u>');
}

function convertInlineMd(text: string): string {
  let html = text;

  // Headings (must be at start of line)
  html = html.replace(/^#### (.+)$/gm, '<h4>$1</h4>');
  html = html.replace(/^### (.+)$/gm, '<h3>$1</h3>');
  html = html.replace(/^## (.+)$/gm, '<h2>$1</h2>');
  html = html.replace(/^# (.+)$/gm, '<h1>$1</h1>');

  // Horizontal rules
  html = html.replace(/^---$/gm, '<hr>');
  html = html.replace(/^\*\*\*$/gm, '<hr>');

  // Blockquotes (the leading `>` was escaped to `&gt;`)
  html = html.replace(/^&gt; (.+)$/gm, '<blockquote><p>$1</p></blockquote>');

  // Task lists
  html = html.replace(
    /^- \[x\] (.+)$/gm,
    '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked></label><div>$1</div></li></ul>',
  );
  html = html.replace(
    /^- \[ \] (.+)$/gm,
    '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><label><input type="checkbox"></label><div>$1</div></li></ul>',
  );

  // Unordered lists
  html = html.replace(/^- (.+)$/gm, '<ul><li>$1</li></ul>');
  html = html.replace(/^\* (.+)$/gm, '<ul><li>$1</li></ul>');

  // Ordered lists
  html = html.replace(/^\d+\. (.+)$/gm, '<ol><li>$1</li></ol>');

  // Merge adjacent list elements
  html = html.replace(/<\/ul>\n<ul>/g, '\n');
  html = html.replace(/<\/ul>\n<ul data-type="taskList">/g, '\n');
  html = html.replace(/<\/ol>\n<ol>/g, '\n');

  // Images (URL kept only when http(s), mailto, tel or relative). The
  // shared URL capture never reaches into markup an earlier rule wrote.
  html = html.replace(MD_IMAGE, (_m, alt: string, rawUrl: string) => {
    const url = safeMarkdownUrl(rawUrl);
    return url ? `<img src="${url}" alt="${alt}">` : alt;
  });

  // Links
  html = html.replace(MD_LINK, (_m, text: string, rawUrl: string) => {
    const url = safeMarkdownUrl(rawUrl);
    return url ? `<a href="${url}">${text}</a>` : text;
  });

  // Highlight ==text==
  html = html.replace(/==([^=]+)==/g, '<mark>$1</mark>');

  // Bold + italic
  html = html.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');

  // Bold
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/__(.+?)__/g, '<strong>$1</strong>');

  // Italic
  html = html.replace(/\*(.+?)\*/g, '<em>$1</em>');
  html = html.replace(/_(.+?)_/g, '<em>$1</em>');

  // Strikethrough
  html = html.replace(/~~(.+?)~~/g, '<s>$1</s>');

  // Inline code
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');

  // Paragraphs: wrap remaining bare lines
  html = html.replace(/^(?!<[a-z/])(.*\S.*)$/gm, '<p>$1</p>');

  // Clean up double newlines into proper spacing
  html = html.replace(/\n{2,}/g, '\n');

  return html;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
