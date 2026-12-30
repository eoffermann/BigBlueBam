/**
 * Helpdesk settings defaults, read side.
 *
 * Rule: a helpdesk_settings row's default_project_id is a project of the
 * row's own org, and its default_phase_id is a phase of that project.
 *
 * PATCH /helpdesk/settings enforces the rule when the values are written
 * (routes/settings.routes.ts) and migration 0406 cleans rows written before
 * that check existed. The helpers here apply the same rule where the values
 * are used (ticket creation, the settings read the Bam Settings page saves
 * back), so a value that does not satisfy it is treated as unset.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { phases, projects } from '../db/schema/bbb-refs.js';

export interface SettingsDefaultsSource {
  org_id: string;
  default_project_id: string | null;
  default_phase_id?: string | null;
}

/**
 * The row's default project when it is a project of the row's org, else
 * null. With `openOnly` (ticket creation) an archived project also counts
 * as unset: customer tickets go only into open projects
 * (lib/customer-portal.ts). The settings read keeps showing an archived
 * default so the admin sees what is configured.
 */
export async function defaultProjectInSettingsOrg(
  settings: SettingsDefaultsSource | null | undefined,
  options: { openOnly?: boolean } = {},
): Promise<string | null> {
  const projectId = settings?.default_project_id;
  if (!settings || !projectId) return null;
  const conditions = [eq(projects.id, projectId), eq(projects.org_id, settings.org_id)];
  if (options.openOnly) conditions.push(eq(projects.is_archived, false));
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(...conditions))
    .limit(1);
  return (row?.id as string | undefined) ?? null;
}

/**
 * The row's default project and phase, each kept only when it satisfies the
 * rule above (the phase also needs the project to be kept).
 */
export async function settingsDefaultsInOrg(
  settings: SettingsDefaultsSource,
): Promise<{ default_project_id: string | null; default_phase_id: string | null }> {
  const projectId = await defaultProjectInSettingsOrg(settings);
  if (!projectId || !settings.default_phase_id) {
    return { default_project_id: projectId, default_phase_id: null };
  }
  const [phase] = await db
    .select({ id: phases.id })
    .from(phases)
    .where(and(eq(phases.id, settings.default_phase_id), eq(phases.project_id, projectId)))
    .limit(1);
  return {
    default_project_id: projectId,
    default_phase_id: (phase?.id as string | undefined) ?? null,
  };
}
