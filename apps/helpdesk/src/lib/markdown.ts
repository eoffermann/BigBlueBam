/**
 * Helpdesk ticket and message rendering: the suite's canonical markdown
 * converter and DOMPurify sanitizer (@bigbluebam/ui/markdown).
 *
 * Render with `sanitizeHtml(markdownToHtml(text))`.
 */
import { markdownToHtml as renderMarkdown, sanitizeHtml } from '@bigbluebam/ui/markdown';

export { sanitizeHtml };

export function markdownToHtml(md: string): string {
  return renderMarkdown(md);
}
