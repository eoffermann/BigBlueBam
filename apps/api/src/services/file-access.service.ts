import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';

/**
 * Who may read which object through GET /files/*.
 *
 * Every service writes into one shared bucket, so the key prefix is the only
 * thing /files can judge an object by. The rule is an allow-list: a key is
 * served only when its prefix is one /files is meant to serve AND the caller
 * belongs to the org that owns it. Anything else is refused, which covers:
 *
 *   - platform backups (backups/...): never through /files, for anyone;
 *     SuperUsers download them through the audited backups route;
 *   - Bin and Blip objects (<org>/bin/..., <org>/blip/...): served by their
 *     own routes, which apply the scan gate and asset visibility;
 *   - Beacon / helpdesk ticket attachments, Brief exports, Blank submission
 *     files and Slack archives: each has its own entity-checked download path.
 *
 * Prefixes served here, and who may read them:
 *
 *   avatars/<file>                       any signed-in user (profile pictures)
 *   uploads/<org>/<file>                 members of <org>          (Bam /upload)
 *   banter/uploads/<org>/<file>          members of <org>          (Banter files)
 *   helpdesk/<org>/<file>                members of <org>          (portal uploads)
 *   attachments/<org>/...                members of <org>          (Slack-imported files)
 *   bill/receipts/<expense>.<ext>        members of the expense's org
 *   bill/invoices/<invoice>.pdf          members of the invoice's org
 *   uploads/<file>, banter/uploads/<file>, helpdesk/<file>
 *                                        any signed-in user. These are keys
 *                                        written before keys carried an org;
 *                                        nothing records their owner, so they
 *                                        keep their old reach.
 *
 * SuperUsers pass the org check (the same rule the project-access middleware
 * applies) but never the prefix allow-list.
 */

export interface FileReader {
  id: string;
  org_id: string;
  is_superuser?: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(v: string | undefined): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

/**
 * Split a key into path segments, or null when the key is not a plain
 * relative object path (empty segments, dot segments, backslashes, control
 * characters or a leading slash).
 */
export function splitFileKey(key: string): string[] | null {
  if (typeof key !== 'string' || key.length === 0 || key.length > 1024) return null;
  if (/[\\\u0000-\u001f\u007f]/.test(key)) return null;
  const parts = key.split('/');
  for (const p of parts) {
    if (p === '' || p === '.' || p === '..') return null;
  }
  return parts;
}

function sameOrg(user: FileReader, orgId: string): boolean {
  if (user.is_superuser === true) return true;
  return user.org_id === orgId;
}

async function orgOfRow(table: 'bill_expenses' | 'bill_invoices', id: string): Promise<string | null> {
  const result = (await db.execute(
    table === 'bill_expenses'
      ? sql`SELECT organization_id FROM bill_expenses WHERE id = ${id} LIMIT 1`
      : sql`SELECT organization_id FROM bill_invoices WHERE id = ${id} LIMIT 1`,
  )) as unknown;
  const rows = (Array.isArray(result) ? result : ((result as { rows?: unknown[] })?.rows ?? [])) as Array<{
    organization_id?: string | null;
  }>;
  return rows[0]?.organization_id ?? null;
}

/** The org segment rule shared by uploads/, banter/uploads/ and helpdesk/. */
function orgScopedOrLegacy(user: FileReader, rest: string[]): boolean {
  // <org>/<file>: new layout, org-scoped.
  if (rest.length === 2 && isUuid(rest[0])) return sameOrg(user, rest[0].toLowerCase());
  // <file>: written before keys carried an org; no owner on record.
  if (rest.length === 1) return true;
  return false;
}

export async function canReadFileKey(user: FileReader | null | undefined, key: string): Promise<boolean> {
  if (!user) return false;
  const parts = splitFileKey(key);
  if (!parts) return false;
  const [head, ...rest] = parts;

  switch (head) {
    case 'avatars':
      return rest.length === 1;
    case 'uploads':
      return orgScopedOrLegacy(user, rest);
    case 'helpdesk':
      return orgScopedOrLegacy(user, rest);
    case 'banter':
      if (rest[0] !== 'uploads') return false;
      return orgScopedOrLegacy(user, rest.slice(1));
    case 'attachments':
      return rest.length >= 2 && isUuid(rest[0]) && sameOrg(user, rest[0].toLowerCase());
    case 'bill': {
      if (rest.length !== 2) return false;
      const m = /^([0-9a-f-]{36})(\.[a-z0-9]{1,8})?$/i.exec(rest[1]!);
      if (!m || !isUuid(m[1])) return false;
      const id = m[1].toLowerCase();
      if (rest[0] === 'receipts') {
        const orgId = await orgOfRow('bill_expenses', id);
        return orgId !== null && sameOrg(user, orgId);
      }
      if (rest[0] === 'invoices') {
        const orgId = await orgOfRow('bill_invoices', id);
        return orgId !== null && sameOrg(user, orgId);
      }
      return false;
    }
    default:
      return false;
  }
}

/** Key for a new Bam /upload object, scoped to the uploader's active org. */
export function buildUploadKey(orgId: string, uuid: string, safeFilename: string): string {
  return `uploads/${orgId}/${uuid}-${safeFilename}`;
}

/**
 * True when a client-supplied key names an object this org uploaded through
 * Bam's /upload route. Used to validate keys recorded on task attachments.
 */
export function isOwnUploadKey(orgId: string, key: string): boolean {
  const parts = splitFileKey(key);
  return parts !== null && parts.length === 3 && parts[0] === 'uploads' && parts[1] === orgId;
}
