import { sql } from 'drizzle-orm';
import { splitObjectKey } from '@bigbluebam/shared';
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
 *   bill/receipts/<expense>.<ext>        viewers or higher in the expense's org
 *   bill/invoices/<invoice>.pdf          viewers or higher in the invoice's org
 *   uploads/<file>, banter/uploads/<file>, helpdesk/<file>
 *                                        keys written before keys carried an
 *                                        org. The owner is looked up from the
 *                                        records that reference the key (see
 *                                        legacyKeyOwners); members of an
 *                                        owning org may read it, and a key
 *                                        that nothing references is refused.
 *
 * "Member of an org" means the org is one of the caller's memberships, not
 * only the org the request is acting in: an image tag cannot send X-Org-Id,
 * so a user in two orgs must still see each org's files whichever org the
 * session last switched to. An API key is pinned to one org and reads only
 * that org's files. SuperUsers pass the org check (the same rule the
 * project-access middleware applies) but never the prefix allow-list.
 */

export interface FileReader {
  id: string;
  /** The org this request acts in (the API key's org for key auth). */
  org_id: string;
  /** The caller's role in org_id. */
  role?: string | null;
  is_superuser?: boolean;
  /** Every org the user belongs to, with the role held there (from the auth plugin). */
  org_memberships?: ReadonlyArray<{ org_id: string; role?: string | null }>;
  /** Non-null when the request authenticated with an API key. */
  api_key_scope?: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(v: string | undefined): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

/**
 * Split a key into path segments, or null when the key is not a plain
 * relative object path. The rule is the shared splitObjectKey.
 */
export function splitFileKey(key: string): string[] | null {
  return splitObjectKey(key);
}

/**
 * The caller's role in the org, or null when the caller does not belong to
 * it. Membership follows isMemberOfOrg: the request's own org carries
 * user.role, other memberships carry their own role, and an API key is
 * pinned to its org.
 */
export function roleInOrg(user: FileReader, orgId: string): string | null {
  const target = orgId.toLowerCase();
  if (user.org_id?.toLowerCase() === target) return user.role ?? null;
  if (user.api_key_scope) return null;
  const m = (user.org_memberships ?? []).find((x) => x.org_id?.toLowerCase() === target);
  return m ? (m.role ?? null) : null;
}

const READER_ROLES = new Set(['viewer', 'member', 'admin', 'owner']);

/**
 * True when the caller is a viewer or higher in the org: the standing the
 * Bill read routes require, so a Bill PDF or receipt is served here only to
 * the roles that may read the record it belongs to. Org guests are refused.
 */
export function isViewerOfOrg(user: FileReader, orgId: string): boolean {
  if (user.is_superuser === true) return true;
  const role = roleInOrg(user, orgId);
  return role !== null && READER_ROLES.has(role);
}

/** True when the caller belongs to the org (see the header comment). */
export function isMemberOfOrg(user: FileReader, orgId: string): boolean {
  if (user.is_superuser === true) return true;
  const target = orgId.toLowerCase();
  if (user.org_id?.toLowerCase() === target) return true;
  // An API key is pinned to its own org; other memberships do not widen it.
  if (user.api_key_scope) return false;
  return (user.org_memberships ?? []).some((m) => m.org_id?.toLowerCase() === target);
}

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: unknown[] })?.rows ?? [])) as T[];
}

async function orgOfRow(table: 'bill_expenses' | 'bill_invoices', id: string): Promise<string | null> {
  const result = (await db.execute(
    table === 'bill_expenses'
      ? sql`SELECT organization_id FROM bill_expenses WHERE id = ${id} LIMIT 1`
      : sql`SELECT organization_id FROM bill_invoices WHERE id = ${id} LIMIT 1`,
  )) as unknown;
  return rowsOf<{ organization_id?: string | null }>(result)[0]?.organization_id ?? null;
}

/**
 * Who owns a key written before keys carried an org.
 *
 * `anySignedIn` is true when the key is a profile picture (users.avatar_url),
 * which every signed-in user may see, the same as avatars/ keys. `orgIds` are
 * the orgs whose records reference the key:
 *
 *   - Bam task attachments (attachments.storage_key / thumbnail_key)
 *   - Banter message attachments (banter_message_attachments)
 *   - images in Bam task descriptions and comments
 *   - images in helpdesk ticket descriptions and messages (org from the
 *     ticket's project, else the customer's org)
 *   - Bureau floor underlays (bureau_floors.background_url)
 *   - org logos (organizations.logo_url)
 *
 * Text columns are matched with strpos on the key itself, which is unique
 * (it carries a random UUID) and needs no escaping.
 */
export interface LegacyKeyOwners {
  anySignedIn: boolean;
  orgIds: string[];
}

const LEGACY_CACHE_TTL_MS = 5 * 60 * 1000;
const LEGACY_CACHE_MAX = 2000;
const legacyCache = new Map<string, { owners: LegacyKeyOwners; expires: number }>();

/** Test hook: forget cached legacy owner lookups. */
export function clearLegacyOwnerCache(): void {
  legacyCache.clear();
}

export async function legacyKeyOwners(key: string): Promise<LegacyKeyOwners> {
  const now = Date.now();
  const cached = legacyCache.get(key);
  if (cached && cached.expires > now) return cached.owners;

  const result = (await db.execute(sql`
    SELECT 'avatar' AS kind, NULL::uuid AS org_id
      FROM users WHERE strpos(avatar_url, ${key}) > 0
    UNION ALL
    SELECT 'org', o.id FROM organizations o WHERE strpos(o.logo_url, ${key}) > 0
    UNION ALL
    SELECT 'org', p.org_id
      FROM attachments a
      JOIN tasks t ON t.id = a.task_id
      JOIN projects p ON p.id = t.project_id
     WHERE a.storage_key = ${key} OR a.thumbnail_key = ${key}
    UNION ALL
    SELECT 'org', ch.org_id
      FROM banter_message_attachments ma
      JOIN banter_messages m ON m.id = ma.message_id
      JOIN banter_channels ch ON ch.id = m.channel_id
     WHERE ma.storage_key = ${key} OR ma.thumbnail_key = ${key}
    UNION ALL
    SELECT 'org', p.org_id
      FROM tasks t JOIN projects p ON p.id = t.project_id
     WHERE strpos(t.description, ${key}) > 0
    UNION ALL
    SELECT 'org', p.org_id
      FROM comments c
      JOIN tasks t ON t.id = c.task_id
      JOIN projects p ON p.id = t.project_id
     WHERE strpos(c.body, ${key}) > 0
    UNION ALL
    SELECT 'org', COALESCE(p.org_id, hu.org_id)
      FROM tickets tk
      LEFT JOIN projects p ON p.id = tk.project_id
      LEFT JOIN helpdesk_users hu ON hu.id = tk.helpdesk_user_id
     WHERE strpos(tk.description, ${key}) > 0
    UNION ALL
    SELECT 'org', COALESCE(p.org_id, hu.org_id)
      FROM ticket_messages tm
      JOIN tickets tk ON tk.id = tm.ticket_id
      LEFT JOIN projects p ON p.id = tk.project_id
      LEFT JOIN helpdesk_users hu ON hu.id = tk.helpdesk_user_id
     WHERE strpos(tm.body, ${key}) > 0
    UNION ALL
    SELECT 'org', f.org_id FROM bureau_floors f WHERE strpos(f.background_url, ${key}) > 0
    LIMIT 200
  `)) as unknown;

  const rows = rowsOf<{ kind?: string; org_id?: string | null }>(result);
  const owners: LegacyKeyOwners = {
    anySignedIn: rows.some((r) => r.kind === 'avatar'),
    orgIds: [...new Set(rows.map((r) => r.org_id).filter((o): o is string => typeof o === 'string'))],
  };

  if (legacyCache.size >= LEGACY_CACHE_MAX) legacyCache.clear();
  legacyCache.set(key, { owners, expires: now + LEGACY_CACHE_TTL_MS });
  return owners;
}

/** The org segment rule shared by uploads/, banter/uploads/ and helpdesk/. */
async function orgScopedOrLegacy(user: FileReader, key: string, rest: string[]): Promise<boolean> {
  // <org>/<file>: org-scoped.
  if (rest.length === 2 && isUuid(rest[0])) return isMemberOfOrg(user, rest[0]);
  // <file>: written before keys carried an org; the owner comes from the
  // records that reference it, and an unreferenced key is refused.
  if (rest.length === 1) {
    let owners: LegacyKeyOwners;
    try {
      owners = await legacyKeyOwners(key);
    } catch {
      return false;
    }
    if (owners.anySignedIn) return true;
    return owners.orgIds.some((orgId) => isMemberOfOrg(user, orgId));
  }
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
      return orgScopedOrLegacy(user, key, rest);
    case 'helpdesk':
      return orgScopedOrLegacy(user, key, rest);
    case 'banter':
      if (rest[0] !== 'uploads') return false;
      return orgScopedOrLegacy(user, key, rest.slice(1));
    case 'attachments':
      return rest.length >= 2 && isUuid(rest[0]) && isMemberOfOrg(user, rest[0]);
    case 'bill': {
      if (rest.length !== 2) return false;
      const m = /^([0-9a-f-]{36})(\.[a-z0-9]{1,8})?$/i.exec(rest[1]!);
      if (!m || !isUuid(m[1])) return false;
      const id = m[1].toLowerCase();
      if (rest[0] === 'receipts') {
        const orgId = await orgOfRow('bill_expenses', id);
        return orgId !== null && isViewerOfOrg(user, orgId);
      }
      if (rest[0] === 'invoices') {
        const orgId = await orgOfRow('bill_invoices', id);
        return orgId !== null && isViewerOfOrg(user, orgId);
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
