// ---------------------------------------------------------------------------
// Task reference rule
//
// A task may only point at rows of its own project: its phase, task state,
// sprint, epic and labels must all carry the task's project_id, and its
// assignee must be a member of the project's org (the assignee picker lists
// org members, so project membership is not required).
//
// Every path that writes those columns calls into this module:
//   - task.service createTask / updateTask / moveTask (REST create, PATCH,
//     move, bulk update/move, CSV import)
//   - task-upsert.service (POST /v1/tasks/upsert-by-external-id)
//   - template.routes (task template create and apply)
//   - sprint.routes POST /sprints/:id/complete (carry-forward target sprint;
//     the listed tasks must also be in the sprint's project)
//   - phase.routes DELETE /phases/:id?migrate_to= (target phase)
// Parent links are checked separately by the parent-link code.
// ---------------------------------------------------------------------------

import { eq, and, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { projects } from '../db/schema/projects.js';
import { phases } from '../db/schema/phases.js';
import { taskStates } from '../db/schema/task-states.js';
import { sprints } from '../db/schema/sprints.js';
import { epics } from '../db/schema/epics.js';
import { labels } from '../db/schema/labels.js';
import { tasks } from '../db/schema/tasks.js';
import { organizationMemberships } from '../db/schema/organization-memberships.js';

export interface TaskReferences {
  phase_id?: string | null;
  state_id?: string | null;
  sprint_id?: string | null;
  epic_id?: string | null;
  label_ids?: string[] | null;
  assignee_id?: string | null;
}

export interface TaskReferenceIssue {
  field: string;
  issue: string;
}

/** Raised when a task write names a phase, state, sprint, epic, label or assignee outside the task's project. */
export class TaskReferenceError extends Error {
  public readonly code = 'VALIDATION_ERROR' as const;
  public readonly statusCode = 400;
  constructor(public readonly details: TaskReferenceIssue[]) {
    super(
      `These values do not belong to this project: ${details.map((d) => d.field).join(', ')}`,
    );
    this.name = 'TaskReferenceError';
  }
}

/** Error envelope for a TaskReferenceError, in the API's standard shape. */
export function taskReferenceErrorBody(err: TaskReferenceError, requestId: string) {
  return {
    error: {
      code: err.code,
      message: err.message,
      details: err.details,
      request_id: requestId,
    },
  };
}

type ProjectScopedTable = typeof phases | typeof taskStates | typeof sprints | typeof epics;

async function belongsToProject(
  table: ProjectScopedTable,
  id: string,
  projectId: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: table.id, project_id: table.project_id })
    .from(table)
    .where(eq(table.id, id))
    .limit(1);
  const row = (rows as Array<{ id: string; project_id: string }>).find((r) => r.id === id);
  return !!row && row.project_id === projectId;
}

/**
 * List every reference in `refs` that points outside `projectId`. Null and
 * undefined values are skipped (they clear or leave the column alone).
 */
export async function findForeignTaskReferences(
  projectId: string,
  refs: TaskReferences,
): Promise<TaskReferenceIssue[]> {
  const issues: TaskReferenceIssue[] = [];

  const single: Array<[keyof TaskReferences, ProjectScopedTable, string]> = [
    ['phase_id', phases, 'phase'],
    ['state_id', taskStates, 'task state'],
    ['sprint_id', sprints, 'sprint'],
    ['epic_id', epics, 'epic'],
  ];
  for (const [field, table, noun] of single) {
    const value = refs[field];
    if (typeof value !== 'string') continue;
    if (!(await belongsToProject(table, value, projectId))) {
      issues.push({ field, issue: `${noun} is not part of this project` });
    }
  }

  const labelIds = [...new Set(refs.label_ids ?? [])];
  if (labelIds.length > 0) {
    const rows = (await db
      .select({ id: labels.id, project_id: labels.project_id })
      .from(labels)
      .where(inArray(labels.id, labelIds))) as Array<{ id: string; project_id: string }>;
    const ok = new Set(rows.filter((r) => r.project_id === projectId).map((r) => r.id));
    const foreign = labelIds.filter((id) => !ok.has(id));
    if (foreign.length > 0) {
      issues.push({ field: 'label_ids', issue: `labels not part of this project: ${foreign.join(', ')}` });
    }
  }

  if (typeof refs.assignee_id === 'string') {
    const assigneeId = refs.assignee_id;
    const projectRows = (await db
      .select({ id: projects.id, org_id: projects.org_id })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1)) as Array<{ id: string; org_id: string }>;
    const project = projectRows.find((p) => p.id === projectId);
    let member = false;
    if (project) {
      const rows = (await db
        .select({ user_id: organizationMemberships.user_id, org_id: organizationMemberships.org_id })
        .from(organizationMemberships)
        .where(
          and(
            eq(organizationMemberships.user_id, assigneeId),
            eq(organizationMemberships.org_id, project.org_id),
          ),
        )
        .limit(1)) as Array<{ user_id: string; org_id: string }>;
      member = rows.some((r) => r.user_id === assigneeId && r.org_id === project.org_id);
    }
    if (!member) {
      issues.push({ field: 'assignee_id', issue: "assignee is not a member of this project's organization" });
    }
  }

  return issues;
}

/** Throw TaskReferenceError when any reference points outside `projectId`. */
export async function assertTaskReferencesInProject(
  projectId: string,
  refs: TaskReferences,
): Promise<void> {
  const issues = await findForeignTaskReferences(projectId, refs);
  if (issues.length > 0) throw new TaskReferenceError(issues);
}

export interface StoredTaskReferences {
  project_id: string;
  phase_id?: string | null;
  state_id?: string | null;
  sprint_id?: string | null;
  epic_id?: string | null;
  labels?: string[] | null;
  assignee_id?: string | null;
}

/**
 * Keep only the references an update actually changes. A value equal to the
 * stored one is dropped (so an edit that resends an older assignee or label
 * does not fail), and only newly added label ids are checked.
 */
export function changedTaskReferences(
  stored: StoredTaskReferences,
  refs: TaskReferences,
): TaskReferences {
  const out: TaskReferences = {};
  for (const field of ['phase_id', 'state_id', 'sprint_id', 'epic_id', 'assignee_id'] as const) {
    const value = refs[field];
    if (value !== undefined && value !== null && value !== stored[field]) out[field] = value;
  }
  if (refs.label_ids) {
    const current = new Set(stored.labels ?? []);
    const added = refs.label_ids.filter((id) => !current.has(id));
    if (added.length > 0) out.label_ids = added;
  }
  return out;
}

/**
 * Update-path check for an existing task: loads the task's project and
 * current references, then checks only what changes. A missing task is left
 * to the caller (its update returns no row and the route answers 404).
 */
export async function assertTaskUpdateReferences(
  taskId: string,
  refs: TaskReferences,
): Promise<void> {
  const hasAny =
    refs.phase_id != null ||
    refs.state_id != null ||
    refs.sprint_id != null ||
    refs.epic_id != null ||
    refs.assignee_id != null ||
    (refs.label_ids?.length ?? 0) > 0;
  if (!hasAny) return;

  const rows = (await db
    .select({
      id: tasks.id,
      project_id: tasks.project_id,
      phase_id: tasks.phase_id,
      state_id: tasks.state_id,
      sprint_id: tasks.sprint_id,
      epic_id: tasks.epic_id,
      assignee_id: tasks.assignee_id,
      labels: tasks.labels,
    })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1)) as Array<StoredTaskReferences & { id: string }>;
  const stored = rows.find((r) => r.id === taskId);
  if (!stored) return;

  await assertTaskReferencesInProject(stored.project_id, changedTaskReferences(stored, refs));
}
