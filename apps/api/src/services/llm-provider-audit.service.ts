/**
 * One-time review of LLM provider rows written before the create route
 * took the owning org from the caller.
 *
 * Every org- or project-scope provider must sit in an org its creator
 * belongs to (SuperUsers may create anywhere), and a project-scope
 * provider must carry its project's org. The create route enforces both
 * today. Rows written earlier may not meet them, and an org-scope row with
 * is_default = true would still be picked by resolveProvider for that org.
 *
 * findMisplacedLlmProviders lists such rows; disableLlmProviders turns
 * them off (enabled = false, is_default = false) without deleting them,
 * so an admin can review and re-create what they want. Run it through the
 * CLI: `node dist/cli.js audit-llm-providers [--disable]`.
 */
import { sql, inArray } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { llmProviders } from '../db/schema/llm-providers.js';

export type MisplacedReason =
  | 'creator_not_in_org'
  | 'project_in_other_org'
  | 'project_missing'
  | 'org_missing';

/** Facts gathered per provider row by the audit query. */
export interface LlmProviderAuditRow {
  id: string;
  name: string;
  scope: string;
  organization_id: string | null;
  project_id: string | null;
  project_org_id: string | null;
  is_default: boolean;
  enabled: boolean;
  created_by: string;
  creator_email: string | null;
  creator_is_superuser: boolean;
  creator_in_org: boolean;
}

export interface MisplacedLlmProvider extends LlmProviderAuditRow {
  reasons: MisplacedReason[];
}

/** Why a provider row breaks the org rules, or [] when it meets them. */
export function classifyLlmProvider(row: LlmProviderAuditRow): MisplacedReason[] {
  if (row.scope === 'system') return [];
  const reasons: MisplacedReason[] = [];

  if (!row.organization_id) {
    reasons.push('org_missing');
  } else if (!row.creator_is_superuser && !row.creator_in_org) {
    reasons.push('creator_not_in_org');
  }

  if (row.scope === 'project') {
    if (!row.project_id || !row.project_org_id) {
      reasons.push('project_missing');
    } else if (row.project_org_id !== row.organization_id) {
      reasons.push('project_in_other_org');
    }
  }

  return reasons;
}

/** The database surface the audit needs (the CLI's drizzle postgres-js handle). */
export type AuditDb = Pick<PostgresJsDatabase<Record<string, never>>, 'execute' | 'update'>;

function rowsOf(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) return result as Record<string, unknown>[];
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** Every non-system provider row that breaks the org rules, with the reasons. */
export async function findMisplacedLlmProviders(db: AuditDb): Promise<MisplacedLlmProvider[]> {
  const result = await db.execute(sql`
    SELECT
      p.id,
      p.name,
      p.scope,
      p.organization_id,
      p.project_id,
      pr.org_id AS project_org_id,
      p.is_default,
      p.enabled,
      p.created_by,
      u.email AS creator_email,
      COALESCE(u.is_superuser, false) AS creator_is_superuser,
      (
        -- Membership only: users.org_id is the home org, never membership.
        p.organization_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM organization_memberships m
          WHERE m.user_id = p.created_by AND m.org_id = p.organization_id
        )
      ) AS creator_in_org
    FROM llm_providers p
    LEFT JOIN users u ON u.id = p.created_by
    LEFT JOIN projects pr ON pr.id = p.project_id
    WHERE p.scope <> 'system'
    ORDER BY p.created_at
  `);

  const out: MisplacedLlmProvider[] = [];
  for (const r of rowsOf(result)) {
    const row: LlmProviderAuditRow = {
      id: String(r.id),
      name: String(r.name ?? ''),
      scope: String(r.scope ?? ''),
      organization_id: str(r.organization_id),
      project_id: str(r.project_id),
      project_org_id: str(r.project_org_id),
      is_default: r.is_default === true,
      enabled: r.enabled === true,
      created_by: String(r.created_by ?? ''),
      creator_email: str(r.creator_email),
      creator_is_superuser: r.creator_is_superuser === true,
      creator_in_org: r.creator_in_org === true,
    };
    const reasons = classifyLlmProvider(row);
    if (reasons.length > 0) out.push({ ...row, reasons });
  }
  return out;
}

/**
 * Turn the given providers off and clear their default flag. Rows are kept
 * so nothing is lost; returns the ids actually updated.
 */
export async function disableLlmProviders(db: AuditDb, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const updated = await db
    .update(llmProviders)
    .set({ enabled: false, is_default: false, updated_at: new Date() })
    .where(inArray(llmProviders.id, [...ids]))
    .returning({ id: llmProviders.id });
  return updated.map((r) => r.id);
}
