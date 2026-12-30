/**
 * Task link title-fetch job (bam-csv-import-plan §4.3 item 3, Phase 0).
 *
 * Queue name: 'task-link-title-fetch' (enqueue-driven, no cron).
 * Payload:    { task_id: string; link_id: string; url: string }
 * Producer:   apps/api/src/services/task-links-queue.service.ts
 *             (enqueueTaskLinkTitleFetch — fire-and-forget).
 *
 * GETs an external link's page, extracts og:title / <title>, and patches
 * the matching entry in tasks.links — but ONLY if the entry's title is
 * still null with title_source 'none' (a user rename that lands while the
 * job is queued always wins).
 *
 * Fetch discipline: the shared outbound URL rule
 * (@bigbluebam/shared/outbound-url, the same one every other service-side
 * fetch of a user-supplied URL uses):
 *   - http/https only; internal hostnames refused; every DNS answer is
 *     checked at connect time against private/loopback/link-local/metadata
 *     ranges (IPv4 and every IPv6 form), so only vetted addresses are dialed.
 *   - redirects followed by safeFetch itself, up to 3 hops, each re-checked.
 *   - 3s timeout for the whole exchange (covers the body read).
 *   - Only the first 64KB of the body is read; <title>/og:title live in
 *     <head> so that is always enough.
 *   - ANY failure (unreachable, non-2xx, junk content, refused destination)
 *     falls back silently: the link keeps title null and the UI shows the
 *     hostname. Logged at warn, never thrown.
 */

import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { sql } from 'drizzle-orm';
import {
  TASK_LINK_TITLE_FETCH_QUEUE,
  type TaskLinkTitleFetchJobData,
} from '@bigbluebam/shared';
import {
  checkOutboundUrl,
  isBlockedAddress,
  readBodyPrefix,
  safeFetch,
  WEB_PORTS_ONLY,
} from '@bigbluebam/shared/outbound-url';
import { getDb } from '../utils/db.js';

// ── Job types ─────────────────────────────────────────────────────
// Queue name + payload are the shared cross-service contract (one source
// of truth in @bigbluebam/shared so the producer can't drift from us).
export { TASK_LINK_TITLE_FETCH_QUEUE, type TaskLinkTitleFetchJobData };

// ── Constants ─────────────────────────────────────────────────────

const FETCH_TIMEOUT_MS = 3_000;
const MAX_REDIRECT_HOPS = 3;
const HTML_READ_CAP_BYTES = 64 * 1024;
const TITLE_MAX_LENGTH = 500;
const USER_AGENT = 'BigBlueBam-LinkTitleFetch/1.0';

// ── Title extraction ──────────────────────────────────────────────

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isNaN(code) ? match : String.fromCodePoint(code);
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isNaN(code) ? match : String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function cleanTitle(raw: string): string | null {
  const cleaned = decodeHtmlEntities(raw).replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX_LENGTH);
  return cleaned.length > 0 ? cleaned : null;
}

/** og:title wins over <title> (usually cleaner: no "| Site Name" suffix). */
function extractTitle(html: string): string | null {
  const ogPatterns = [
    /<meta[^>]*property\s*=\s*["']og:title["'][^>]*content\s*=\s*["']([^"']*)["']/i,
    /<meta[^>]*content\s*=\s*["']([^"']*)["'][^>]*property\s*=\s*["']og:title["']/i,
  ];
  for (const pattern of ogPatterns) {
    const match = html.match(pattern);
    if (match?.[1]) {
      const title = cleanTitle(match[1]);
      if (title) return title;
    }
  }
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch?.[1]) return cleanTitle(titleMatch[1]);
  return null;
}

// ── Guarded fetch ─────────────────────────────────────────────────

/**
 * Fetch the page and extract a title. Returns null on ANY failure —
 * the caller treats null as "leave the link untitled".
 */
async function fetchPageTitle(
  rawUrl: string,
  logger: Logger,
  fetchImpl: typeof fetch | undefined,
): Promise<string | null> {
  try {
    const res = await safeFetch(
      rawUrl,
      {
        method: 'GET',
        headers: {
          accept: 'text/html,application/xhtml+xml',
          'user-agent': USER_AGENT,
        },
      },
      {
        fetchImpl,
        maxRedirects: MAX_REDIRECT_HOPS,
        timeoutMs: FETCH_TIMEOUT_MS,
        // Any member can add a link, so only ordinary web ports are reached.
        allowedPorts: WEB_PORTS_ONLY,
      },
    );

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      logger.warn({ url: rawUrl, status: res.status }, 'task-link-title-fetch: non-2xx response');
      return null;
    }

    const contentType = res.headers.get('content-type');
    if (contentType && !/html/i.test(contentType)) {
      await res.body?.cancel().catch(() => {});
      logger.warn({ url: rawUrl, contentType }, 'task-link-title-fetch: non-HTML content type');
      return null;
    }

    const html = await readBodyPrefix(res, HTML_READ_CAP_BYTES);
    return extractTitle(html);
  } catch (err) {
    logger.warn(
      { url: rawUrl, err: err instanceof Error ? err.message : String(err) },
      'task-link-title-fetch: fetch failed or destination refused',
    );
    return null;
  }
}

// ── Processor ─────────────────────────────────────────────────────

export async function processTaskLinkTitleFetchJob(
  job: Job<TaskLinkTitleFetchJobData>,
  logger: Logger,
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  const { task_id, link_id, url } = job.data;

  const title = await fetchPageTitle(url, logger, opts.fetchImpl);
  if (!title) {
    // Best-effort by design: the link stays untitled and the UI falls
    // back to hostname display. Already logged at warn inside the fetch.
    return;
  }

  const db = getDb();

  // Rebuild the links array, patching only the matching entry — and only
  // while its title is still null with title_source 'none'. The WHERE
  // EXISTS guard makes the whole UPDATE a no-op if a user assigned a
  // title (or removed the link) while this job sat in the queue, and
  // guarantees jsonb_agg never collapses a non-matching row set to NULL.
  const updated = await db.execute<{ id: string }>(sql`
    UPDATE tasks
    SET links = (
      SELECT jsonb_agg(
        CASE
          WHEN elem->>'id' = ${link_id}
           AND elem->>'title' IS NULL
           AND elem->>'title_source' = 'none'
          THEN elem || jsonb_build_object('title', ${title}::text, 'title_source', 'fetched')
          ELSE elem
        END
        ORDER BY ord
      )
      FROM jsonb_array_elements(tasks.links) WITH ORDINALITY AS t(elem, ord)
    ),
    updated_at = NOW()
    WHERE id = ${task_id}
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(tasks.links) AS pending
        WHERE pending->>'id' = ${link_id}
          AND pending->>'title' IS NULL
          AND pending->>'title_source' = 'none'
      )
    RETURNING id
  `);

  const row = updated[0] as { id: string } | undefined;
  if (!row) {
    logger.info(
      { jobId: job.id, task_id, link_id },
      'task-link-title-fetch: link gone or already titled, skipping',
    );
    return;
  }

  logger.info(
    { jobId: job.id, task_id, link_id, title },
    'task-link-title-fetch: title patched onto task link',
  );
}

// ── Test harness ──────────────────────────────────────────────────

export const __test__ = {
  /** Parse-time half of the shared outbound rule, in this job's old shape. */
  checkUrlSync: (rawUrl: string) => ({
    safe: checkOutboundUrl(rawUrl, { allowedPorts: WEB_PORTS_ONLY }).ok,
  }),
  isBlockedIPv4: (ip: string) => isBlockedAddress(ip),
  isBlockedIPv6: (ip: string) => isBlockedAddress(ip),
  extractTitle,
  decodeHtmlEntities,
  fetchPageTitle,
  FETCH_TIMEOUT_MS,
  MAX_REDIRECT_HOPS,
  HTML_READ_CAP_BYTES,
  TITLE_MAX_LENGTH,
};
