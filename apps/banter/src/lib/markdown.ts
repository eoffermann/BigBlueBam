/**
 * Banter message rendering: the suite's canonical markdown converter and
 * DOMPurify sanitizer (@bigbluebam/ui/markdown), with Banter's @mention
 * highlighting and PREFIX-123 task-reference links switched on.
 *
 * Render with `sanitizeHtml(markdownToHtml(text))`.
 */
import { markdownToHtml as renderMarkdown, sanitizeHtml } from '@bigbluebam/ui/markdown';

export { sanitizeHtml };

export function markdownToHtml(md: string): string {
  return renderMarkdown(md, { mentions: true, taskRefs: true });
}
