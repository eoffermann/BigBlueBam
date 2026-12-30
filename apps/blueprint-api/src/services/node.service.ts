import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  blueprintNodes,
  blueprintEdges,
  tasksStub,
  projects,
  projectMemberships,
} from '../db/schema/index.js';
import { callDualRead } from '@bigbluebam/permissions';
import { NotFoundError, PermissionCheckUnavailableError } from '../lib/errors.js';
import { env } from '../env.js';

export type NodeRow = typeof blueprintNodes.$inferSelect;

/** The user making a node change, in the org of the diagram being edited. */
export interface NodeActor {
  id: string;
  org_id: string;
  is_superuser?: boolean;
}

/** The permission PATCH /tasks/:id requires in Bam. */
export const TASK_UPDATE_PERMISSION = 'bam.task.update';

/**
 * A node may link to a Bam task only when the user could edit that task
 * through PATCH /tasks/:id in Bam:
 *   - the task is in a project of the diagram's org,
 *   - the user is a member of that project, or a SuperUser, and
 *   - the user holds bam.task.update there (the built-in Viewer and Guest
 *     groups do not, unless an override grants it).
 * The api's /internal/sync-from-blueprint route applies the same checks
 * when a label edit reaches the task. Answers 404 when the user may not,
 * like Bam does, and 503 when the permission check cannot be completed.
 */
export async function assertCanLinkTask(actor: NodeActor, taskId: string): Promise<void> {
  const [task] = await db
    .select({ id: tasksStub.id, project_id: tasksStub.project_id })
    .from(tasksStub)
    .innerJoin(projects, eq(tasksStub.project_id, projects.id))
    .where(and(eq(tasksStub.id, taskId), eq(projects.org_id, actor.org_id)))
    .limit(1);
  if (!task) throw new NotFoundError('Task not found');
  if (actor.is_superuser) return;
  const [membership] = await db
    .select({ user_id: projectMemberships.user_id })
    .from(projectMemberships)
    .where(
      and(eq(projectMemberships.project_id, task.project_id), eq(projectMemberships.user_id, actor.id)),
    )
    .limit(1);
  if (!membership) throw new NotFoundError('Task not found');

  // Resolved on every call, whatever BBB_PERMISSIONS_ENFORCE says, because
  // the link carries edits into Bam outside any Bam route gate.
  const outcome = await callDualRead(
    { apiInternalUrl: env.BBB_API_INTERNAL_URL, internalSecret: env.INTERNAL_SERVICE_SECRET ?? '' },
    {
      user_id: actor.id,
      permission_id: TASK_UPDATE_PERMISSION,
      scope: { org_id: actor.org_id, project_id: task.project_id },
      source: 'blueprint-api',
    },
  );
  if (outcome.kind === 'unavailable') throw new PermissionCheckUnavailableError();
  if (outcome.decision !== 'allow') throw new NotFoundError('Task not found');
}

/**
 * Check a node's cross-product link before it is stored. Only 'bam.task'
 * links have server-side effects (two-way title/description sync and the
 * promote plan), so those are the links that must point at a task the user
 * can work on in the same org. Other types are display-only pointers.
 */
export async function assertNodeRefAllowed(
  actor: NodeActor,
  refType: string | null | undefined,
  refId: string | null | undefined,
): Promise<void> {
  if (refType === 'bam.task' && refId) await assertCanLinkTask(actor, refId);
}

export async function listNodes(diagramId: string) {
  return await db.select().from(blueprintNodes).where(eq(blueprintNodes.diagram_id, diagramId));
}

export interface CreateNodeInput {
  shape?: string;
  label?: string;
  description?: string;
  parent_node_id?: string | null;
  position_x?: number;
  position_y?: number;
  width?: number;
  height?: number;
  z_index?: number;
  pinned?: boolean;
  style?: Record<string, unknown>;
  data?: Record<string, unknown>;
  ref_entity_type?: string | null;
  ref_entity_id?: string | null;
}

export async function createNode(
  diagramId: string,
  input: CreateNodeInput,
  actor: NodeActor,
): Promise<NodeRow> {
  await assertNodeRefAllowed(actor, input.ref_entity_type, input.ref_entity_id);
  const [row] = await db
    .insert(blueprintNodes)
    .values({
      diagram_id: diagramId,
      parent_node_id: input.parent_node_id ?? null,
      shape: input.shape ?? 'rounded',
      label: input.label ?? '',
      description: input.description ?? null,
      position_x: input.position_x ?? 0,
      position_y: input.position_y ?? 0,
      width: input.width ?? 160,
      height: input.height ?? 56,
      z_index: input.z_index ?? 0,
      pinned: input.pinned ?? false,
      style: (input.style ?? {}) as Record<string, unknown>,
      data: (input.data ?? {}) as Record<string, unknown>,
      ref_entity_type: input.ref_entity_type ?? null,
      ref_entity_id: input.ref_entity_id ?? null,
    })
    .returning();
  return row!;
}

export interface UpdateNodeInput {
  shape?: string;
  label?: string;
  description?: string | null;
  parent_node_id?: string | null;
  width?: number;
  height?: number;
  z_index?: number;
  pinned?: boolean;
  style?: Record<string, unknown>;
  data?: Record<string, unknown>;
  ref_entity_type?: string | null;
  ref_entity_id?: string | null;
}

export async function updateNode(
  diagramId: string,
  nodeId: string,
  patch: UpdateNodeInput,
  actor: NodeActor,
): Promise<NodeRow> {
  if (patch.ref_entity_type !== undefined || patch.ref_entity_id !== undefined) {
    // Check the link the node will carry after this patch, which may
    // combine a new type with the existing id or the other way round.
    const [existing] = await db
      .select({
        ref_entity_type: blueprintNodes.ref_entity_type,
        ref_entity_id: blueprintNodes.ref_entity_id,
      })
      .from(blueprintNodes)
      .where(and(eq(blueprintNodes.id, nodeId), eq(blueprintNodes.diagram_id, diagramId)))
      .limit(1);
    if (!existing) throw new NotFoundError('Node not found');
    await assertNodeRefAllowed(
      actor,
      patch.ref_entity_type !== undefined ? patch.ref_entity_type : existing.ref_entity_type,
      patch.ref_entity_id !== undefined ? patch.ref_entity_id : existing.ref_entity_id,
    );
  }
  const update: Record<string, unknown> = { updated_at: new Date() };
  for (const key of Object.keys(patch) as Array<keyof UpdateNodeInput>) {
    if (patch[key] !== undefined) update[key] = patch[key];
  }
  const [row] = await db
    .update(blueprintNodes)
    .set(update)
    .where(and(eq(blueprintNodes.id, nodeId), eq(blueprintNodes.diagram_id, diagramId)))
    .returning();
  if (!row) throw new NotFoundError('Node not found');

  // Blueprint↔Bam two-way sync: if a node references a Bam task and its
  // label or description changed, push the change into Bam via the api's
  // internal sync endpoint. The api writes raw (no service-layer round-
  // trip) so it never loops back here. Failures are swallowed because
  // the canonical Blueprint write already succeeded.
  if (
    row.ref_entity_type === 'bam.task' &&
    row.ref_entity_id &&
    (patch.label !== undefined || patch.description !== undefined) &&
    env.INTERNAL_SERVICE_SECRET
  ) {
    // org_id and user_id let the api apply the task only inside this org
    // and only when this user can edit it.
    const payload: Record<string, unknown> = {
      task_id: row.ref_entity_id,
      org_id: actor.org_id,
      user_id: actor.id,
    };
    if (patch.label !== undefined) payload.title = patch.label;
    if (patch.description !== undefined) payload.description = patch.description;
    // The api registers /internal/* routes at the root, NOT under /v1.
    void fetch(`${env.BBB_API_INTERNAL_URL}/internal/sync-from-blueprint`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Secret': env.INTERNAL_SERVICE_SECRET,
      },
      body: JSON.stringify(payload),
    })
      .then((res) => {
        // 404 is the normal answer when the editor may not edit the task.
        // Anything else usually means api and blueprint-api disagree on
        // the payload (one deployed without the other), so say so rather
        // than drop every sync silently.
        if (!res.ok && res.status !== 404) {
          console.warn(
            `[blueprint-sync] api refused the node sync for task ${row.ref_entity_id}: HTTP ${res.status}`,
          );
        }
      })
      .catch(() => {
        // best-effort; canonical write already landed
      });
  }

  return row;
}

export async function moveNode(
  diagramId: string,
  nodeId: string,
  positionX: number,
  positionY: number,
  pinned?: boolean,
): Promise<NodeRow> {
  const update: Record<string, unknown> = {
    position_x: positionX,
    position_y: positionY,
    updated_at: new Date(),
  };
  if (pinned !== undefined) update.pinned = pinned;
  const [row] = await db
    .update(blueprintNodes)
    .set(update)
    .where(and(eq(blueprintNodes.id, nodeId), eq(blueprintNodes.diagram_id, diagramId)))
    .returning();
  if (!row) throw new NotFoundError('Node not found');
  return row;
}

/**
 * Duplicate a node within the same diagram. Copies every visual attribute
 * (label, shape, size, style, data, cross-product ref) and offsets the
 * position so the clone doesn't sit exactly on top of the original. The
 * caller can override the offset; defaults to +32px down-right which
 * matches the visual nudge most diagram tools use.
 *
 * Containment (parent_node_id), pinned state, and z-index ARE preserved.
 * Edges are NOT duplicated — connecting the clone is the caller's call.
 */
export async function duplicateNode(
  diagramId: string,
  nodeId: string,
  offsetX = 32,
  offsetY = 32,
): Promise<NodeRow> {
  const [source] = await db
    .select()
    .from(blueprintNodes)
    .where(and(eq(blueprintNodes.id, nodeId), eq(blueprintNodes.diagram_id, diagramId)))
    .limit(1);
  if (!source) throw new NotFoundError('Node not found');

  const [row] = await db
    .insert(blueprintNodes)
    .values({
      diagram_id: diagramId,
      parent_node_id: source.parent_node_id,
      shape: source.shape,
      label: source.label,
      description: source.description,
      position_x: source.position_x + offsetX,
      position_y: source.position_y + offsetY,
      width: source.width,
      height: source.height,
      z_index: source.z_index,
      pinned: source.pinned,
      style: source.style as Record<string, unknown>,
      data: source.data as Record<string, unknown>,
      ref_entity_type: source.ref_entity_type,
      ref_entity_id: source.ref_entity_id,
    })
    .returning();
  return row!;
}

export async function deleteNode(diagramId: string, nodeId: string) {
  // Collect cascaded edges first so we can announce them on the realtime channel.
  const cascaded = await db
    .select({ id: blueprintEdges.id })
    .from(blueprintEdges)
    .where(
      and(
        eq(blueprintEdges.diagram_id, diagramId),
        // edges either source or target this node
        // CASCADE on FK handles deletion, we just gather ids
      ),
    );
  const touchingEdges = cascaded
    .map((c) => c.id)
    .filter(Boolean);
  const [row] = await db
    .delete(blueprintNodes)
    .where(and(eq(blueprintNodes.id, nodeId), eq(blueprintNodes.diagram_id, diagramId)))
    .returning({ id: blueprintNodes.id });
  if (!row) throw new NotFoundError('Node not found');
  return { id: row.id, cascaded_edge_ids: touchingEdges };
}
