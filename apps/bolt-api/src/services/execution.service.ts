import { eq, and, asc, desc, gt, sql, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  boltExecutions,
  boltExecutionSteps,
  boltAutomations,
} from '../db/schema/index.js';

// ---------------------------------------------------------------------------
// Error class
// ---------------------------------------------------------------------------

export class ExecutionError extends Error {
  code: string;
  statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'ExecutionError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ExecutionStatus = 'running' | 'success' | 'partial' | 'failed' | 'skipped';

export interface ListExecutionFilters {
  automationId: string;
  orgId: string;
  status?: string;
  cursor?: string;
  limit?: number;
}

export interface ListOrgExecutionFilters {
  orgId: string;
  status?: string;
  cursor?: string;
  limit?: number;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export async function listExecutions(filters: ListExecutionFilters) {
  // Verify automation belongs to org
  const [automation] = await db
    .select({ id: boltAutomations.id })
    .from(boltAutomations)
    .where(
      and(
        eq(boltAutomations.id, filters.automationId),
        eq(boltAutomations.org_id, filters.orgId),
      ),
    )
    .limit(1);

  if (!automation) {
    throw new ExecutionError('NOT_FOUND', 'Automation not found', 404);
  }

  const conditions: any[] = [eq(boltExecutions.automation_id, filters.automationId)];

  if (filters.status) {
    conditions.push(eq(boltExecutions.status, filters.status as ExecutionStatus));
  }

  const limit = Math.min(filters.limit ?? 50, 100);

  if (filters.cursor) {
    conditions.push(gt(boltExecutions.started_at, new Date(filters.cursor)));
  }

  const rows = await db
    .select()
    .from(boltExecutions)
    .where(and(...conditions))
    .orderBy(desc(boltExecutions.started_at))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor =
    hasMore && data.length > 0 ? data[data.length - 1]!.started_at.toISOString() : null;

  return {
    data,
    meta: {
      next_cursor: nextCursor,
      has_more: hasMore,
    },
  };
}

/** The signed-in user asking for an execution. */
export interface ExecutionViewer {
  id: string;
  role: string;
  is_superuser: boolean;
}

/**
 * Who may see a step's resolved parameters and the full tool response.
 * Actions run with the rights of the person who last wrote them, so their
 * results can hold data other org members cannot read. Step detail is shown
 * to the automation owner, the person the actions run as, org admins and
 * owners, and SuperUsers. Everyone else in the org still sees each step's
 * tool, status, error and duration.
 */
export function canSeeStepDetail(
  viewer: ExecutionViewer,
  automation: { created_by: string; actions_updated_by: string | null },
): boolean {
  if (viewer.is_superuser) return true;
  if (viewer.role === 'admin' || viewer.role === 'owner') return true;
  if (viewer.id === automation.created_by) return true;
  return viewer.id === (automation.actions_updated_by ?? automation.created_by);
}

/** Load an execution and its parent automation, enforcing org isolation. */
async function loadExecutionInOrg(id: string, orgId: string) {
  const [execution] = await db
    .select()
    .from(boltExecutions)
    .where(eq(boltExecutions.id, id))
    .limit(1);

  if (!execution) return null;

  // Verify org isolation via the parent automation
  const [automation] = await db
    .select({
      org_id: boltAutomations.org_id,
      created_by: boltAutomations.created_by,
      actions_updated_by: boltAutomations.actions_updated_by,
    })
    .from(boltAutomations)
    .where(eq(boltAutomations.id, execution.automation_id))
    .limit(1);

  if (!automation || automation.org_id !== orgId) return null;

  return { execution, automation };
}

export async function getExecution(id: string, orgId: string, viewer: ExecutionViewer) {
  const loaded = await loadExecutionInOrg(id, orgId);
  if (!loaded) return null;
  const { execution, automation } = loaded;

  const rows = await db
    .select()
    .from(boltExecutionSteps)
    .where(eq(boltExecutionSteps.execution_id, id))
    .orderBy(asc(boltExecutionSteps.step_index));

  const showDetail = canSeeStepDetail(viewer, automation);
  const steps = rows.map((step) =>
    showDetail
      ? { ...step, detail_hidden: false }
      : { ...step, parameters_resolved: null, response: null, detail_hidden: true },
  );

  return { ...execution, steps };
}

export async function listOrgExecutions(filters: ListOrgExecutionFilters) {
  // Get all automation IDs for the org
  const automationRows = await db
    .select({ id: boltAutomations.id })
    .from(boltAutomations)
    .where(eq(boltAutomations.org_id, filters.orgId));

  if (automationRows.length === 0) {
    return { data: [], meta: { next_cursor: null, has_more: false } };
  }

  const automationIds = automationRows.map((r) => r.id);

  const conditions: any[] = [
    inArray(boltExecutions.automation_id, automationIds),
  ];

  if (filters.status) {
    conditions.push(eq(boltExecutions.status, filters.status as ExecutionStatus));
  }

  const limit = Math.min(filters.limit ?? 50, 100);

  if (filters.cursor) {
    conditions.push(gt(boltExecutions.started_at, new Date(filters.cursor)));
  }

  const rows = await db
    .select({
      execution: boltExecutions,
      automation_name: boltAutomations.name,
    })
    .from(boltExecutions)
    .innerJoin(boltAutomations, eq(boltAutomations.id, boltExecutions.automation_id))
    .where(and(...conditions))
    .orderBy(desc(boltExecutions.started_at))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const data = (hasMore ? rows.slice(0, limit) : rows).map((r) => ({
    ...r.execution,
    automation_name: r.automation_name,
  }));
  const nextCursor =
    hasMore && data.length > 0 ? data[data.length - 1]!.started_at.toISOString() : null;

  return {
    data,
    meta: {
      next_cursor: nextCursor,
      has_more: hasMore,
    },
  };
}

export async function retryExecution(executionId: string, orgId: string) {
  const loaded = await loadExecutionInOrg(executionId, orgId);
  if (!loaded) {
    throw new ExecutionError('NOT_FOUND', 'Execution not found', 404);
  }
  const existing = loaded.execution;

  if (existing.status !== 'failed' && existing.status !== 'partial') {
    throw new ExecutionError(
      'BAD_REQUEST',
      `Cannot retry execution with status '${existing.status}'; must be failed or partial`,
      400,
    );
  }

  // Enforce max_executions_per_hour from the parent automation
  const [automation] = await db
    .select({
      max_executions_per_hour: boltAutomations.max_executions_per_hour,
    })
    .from(boltAutomations)
    .where(eq(boltAutomations.id, existing.automation_id))
    .limit(1);

  if (automation) {
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const [countRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(boltExecutions)
      .where(
        and(
          eq(boltExecutions.automation_id, existing.automation_id),
          gt(boltExecutions.started_at, oneHourAgo),
        ),
      );

    if (countRow && countRow.count >= automation.max_executions_per_hour) {
      throw new ExecutionError(
        'RATE_LIMITED',
        `Automation has reached its limit of ${automation.max_executions_per_hour} executions per hour`,
        429,
      );
    }
  }

  // Create a new execution record marked as running (actual execution is async via worker)
  const [newExecution] = await db
    .insert(boltExecutions)
    .values({
      automation_id: existing.automation_id,
      status: 'running',
      trigger_event: existing.trigger_event,
      conditions_met: true,
    })
    .returning();

  return newExecution!;
}
