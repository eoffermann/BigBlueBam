// Which population member names a reader may see (#250, residual of #227).
//
// The change.* probes list repositories by name: population_checked, population_unlisted and
// summary.repos[].repo are "<owner>/<name>" of github_integrations rows, each attached to a Bam
// project. A repository name is visible to a reader only when the reader can see a Bam project it
// is connected to: can_access(reader, 'bam.project', project_id), the same rule the api's
// preflightGithubPrEvent applies to the PRs themselves. Owning the control does not widen this.
//
// A name that is not a connected repository in this organization (a name someone typed into the
// control's expected list, an app name for the logging probes) is not tied to any project, so it
// is shown to detail viewers as before. A failing can_access fails closed.

import type { Viewer } from '../services/types.js';
import { type CitationBatchOptions, readersMayMany } from './asker.js';
import type { Tx } from '../engine/context.js';

export type CanAccessFn = (askerUserId: string, entityType: string, entityId: string) => Promise<boolean>;

/** A verdict per name: may this reader see it. */
export type NameVisible = (name: string) => boolean;

/** Lower-cased "<owner>/<name>" -> the Bam projects the repository is connected to in this org. */
export async function repositoryProjects(tx: Tx, orgId: string, names: string[]): Promise<Map<string, string[]>> {
  const wanted = [...new Set(names.filter((n) => typeof n === 'string' && n.length > 0).map((n) => n.toLowerCase()))];
  const out = new Map<string, string[]>();
  if (wanted.length === 0) return out;
  const rows = await tx`
    SELECT DISTINCT lower(gi.repo_owner || '/' || gi.repo_name) AS repo, gi.project_id::text AS project_id
      FROM github_integrations gi
      JOIN projects p ON p.id = gi.project_id
     WHERE p.org_id = ${orgId}
       AND lower(gi.repo_owner || '/' || gi.repo_name) = ANY (${wanted})`;
  for (const r of rows) {
    const repo = String(r.repo);
    out.set(repo, [...(out.get(repo) ?? []), String(r.project_id)]);
  }
  return out;
}

/**
 * The visibility verdict for every name, given which projects each repository is connected to.
 * Every distinct project behind a named repository is resolved in one readersMayMany pass (the
 * viewer and, reading for a person, the asker too, #414): deduped, bounded fan-out, one aggregate
 * deadline (#427). Pass opts.deadlineAt to share the ceiling with the read's citation pass. A
 * project not confirmed in time counts as not visible (fail closed). Pure apart from canAccess,
 * for tests.
 */
export async function nameVisibility(
  canAccess: CanAccessFn,
  viewer: Pick<Viewer, 'id' | 'asker_id'>,
  names: string[],
  projectsOf: Map<string, string[]>,
  opts: CitationBatchOptions = {},
): Promise<NameVisible> {
  const wanted = [...new Set(names.map((n) => String(n).toLowerCase()))];
  // A name that is not a connected repository is not project data: never asked, never hidden.
  const projectRefs = wanted.flatMap((name) => (projectsOf.get(name) ?? []).map((pid) => ({ entity_type: 'bam.project', entity_id: pid })));
  const may = projectRefs.length > 0 ? await readersMayMany(canAccess, viewer, projectRefs, opts) : () => false;
  const hidden = new Set<string>();
  for (const name of wanted) {
    const projects = projectsOf.get(name);
    if (!projects || projects.length === 0) continue;
    if (!projects.some((pid) => may({ entity_type: 'bam.project', entity_id: pid }))) hidden.add(name);
  }
  return (name: string) => !hidden.has(String(name).toLowerCase());
}

/** repositoryProjects + nameVisibility in one call. */
export async function populationVisibility(
  tx: Tx,
  canAccess: CanAccessFn,
  viewer: Viewer,
  names: string[],
  opts: CitationBatchOptions = {},
): Promise<NameVisible> {
  return nameVisibility(canAccess, viewer, names, await repositoryProjects(tx, viewer.org_id, names), opts);
}

/** Every population member name a snapshot row carries (checked, unlisted, summary.repos). */
export function populationNames(row: { population_checked?: unknown; population_unlisted?: unknown; summary?: unknown }): string[] {
  const names: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === 'string') names.push(v);
  };
  if (Array.isArray(row.population_checked)) row.population_checked.forEach(push);
  if (Array.isArray(row.population_unlisted)) row.population_unlisted.forEach(push);
  const repos = (row.summary as Record<string, unknown> | null | undefined)?.repos;
  if (Array.isArray(repos)) for (const r of repos) push((r as Record<string, unknown> | null)?.repo);
  return names;
}
