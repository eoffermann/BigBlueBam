import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { banterSettings } from '../db/schema/index.js';

const URL_RE = /https?:\/\/[^\s<>"')\]]+/i;

/** True when the (sanitized) content contains an http(s) URL. */
export function containsUrl(content: string): boolean {
  return URL_RE.test(content);
}

/**
 * Value for banter_messages.has_link_preview: the message has a URL and the
 * org has link previews on (banter_settings.enable_link_previews, default
 * true when the org has no settings row). The web only renders previews for
 * messages with this flag; nothing ever set it before, so previews never
 * showed.
 */
export async function shouldShowLinkPreview(orgId: string, content: string): Promise<boolean> {
  if (!containsUrl(content)) return false;
  try {
    const [row] = await db
      .select({ enabled: banterSettings.enable_link_previews })
      .from(banterSettings)
      .where(eq(banterSettings.org_id, orgId))
      .limit(1);
    return row?.enabled ?? true;
  } catch {
    return true;
  }
}
