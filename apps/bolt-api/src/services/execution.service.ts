import { eq, and, asc, desc, gt, sql, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  boltExecutions,
  boltExecutionSteps,
  boltAutomations,
} from '../db/schema/index.js';
import {
  automationRunsVisibleTo,
  canSeeAutomationRuns,
  canSeeRunContent,
  type AccessUser,
} from '../lib/automation-access.js';
import { shapeExecution, shapeStep } from '../lib/run-content.js';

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
  viewer: ExecutionViewer;
  status?: string;
  cursor?: string;
  limit?: number;
}

export interface ListOrgExecutionFilters {
  orgId: string;
  viewer: ExecutionViewer;
  status?: string;
  cursor?: string;
  limit?: number;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export async function listExecutions(filters: ListExecutionFilters) {
  // Verify automation belongs to org and the viewer may see its runs
  const [automation] = await db
    .select({
      id: boltAutomations.id,
      created_by: boltAutomations.created_by,
      actions_updated_by: boltAutomations.actions_updated_by,
    })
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
  if (!canSeeAutomationRuns(filters.viewer, automation)) {
    throw new ExecutionError(
      'FORBIDDEN',
      "Only the automation's owner, the person it runs as, or an org admin can see its run history.",
      403,
    );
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
  const showContent = canSeeRunContent(filters.viewer, automation);
  const data = (hasMore ? rows.slice(0, limit) : rows).map((r) => shapeExecution(r, showContent));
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

/**
 * The signed-in user asking for executions. An execution carries a copy of
 * its triggering event and each step's resolved parameters and tool
 * response (actions run with the rights of the person who last wrote them),
 * so it is shown only to people allowed to see the automation's runs
 * (canSeeAutomationRuns), and its content only to the owner and the person
 * the actions run as (canSeeRunContent); org admins who are neither get the
 * run with its content left out (lib/run-content.ts).
 */
export type ExecutionViewer = AccessUser;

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

/**
 * Load one execution with its steps. Returns null when it does not exist,
 * belongs to another org, or the viewer may not see the automation's runs
 * (a 404 either way, so existence is not revealed).
 */
export async function getExecution(id: string, orgId: string, viewer: ExecutionViewer) {
  const loaded = await loadExecutionInOrg(id, orgId);
  if (!loaded) return null;
  const { execution, automation } = loaded;
  if (!canSeeAutomationRuns(viewer, automation)) return null;

  const rows = await db
    .select()
    .from(boltExecutionSteps)
    .where(eq(boltExecutionSteps.execution_id, id))
    .orderBy(asc(boltExecutionSteps.step_index));

  // The event copy, condition values and step detail are shown only to the
  // owner and the person the actions run as.
  const showContent = canSeeRunContent(viewer, automation);
  const steps = rows.map((step) => shapeStep(step, showContent));

  return { ...shapeExecution(execution, showContent), steps };
}

export async function listOrgExecutions(filters: ListOrgExecutionFilters) {
  // Automations in the org whose runs the viewer may see
  const visible = automationRunsVisibleTo(filters.viewer);
  const automationRows = await db
    .select({ id: boltAutomations.id })
    .from(boltAutomations)
    .where(
      visible
        ? and(eq(boltAutomations.org_id, filters.orgId), visible)
        : eq(boltAutomations.org_id, filters.orgId),
    );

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
      created_by: boltAutomations.created_by,
      actions_updated_by: boltAutomations.actions_updated_by,
    })
    .from(boltExecutions)
    .innerJoin(boltAutomations, eq(boltAutomations.id, boltExecutions.automation_id))
    .where(and(...conditions))
    .orderBy(desc(boltExecutions.started_at))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const data = (hasMore ? rows.slice(0, limit) : rows).map((r) => ({
    ...shapeExecution(
      r.execution,
      canSeeRunContent(filters.viewer, {
        created_by: r.created_by,
        actions_updated_by: r.actions_updated_by,
      }),
    ),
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

export async function retryExecution(
  executionId: string,
  orgId: string,
  viewer: ExecutionViewer,
) {
  const loaded = await loadExecutionInOrg(executionId, orgId);
  if (!loaded || !canSeeAutomationRuns(viewer, loaded.automation)) {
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

  // The new row carries the original trigger event; show it only to the
  // people who may see run content.
  return shapeExecution(newExecution!, canSeeRunContent(viewer, loaded.automation));
}
