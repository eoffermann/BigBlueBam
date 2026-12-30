/**
 * Diagram-level operations: CRUD on blueprint_diagrams, plus the
 * one-payload graph read (diagrams/:id/graph), archive, version
 * snapshots, star toggle, and collaborator management. Node and edge
 * mutations live in their own services.
 */
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  blueprintDiagrams,
  blueprintNodes,
  blueprintEdges,
  blueprintDiagramVersions,
  blueprintCollaborators,
  blueprintComments,
  blueprintStars,
  tasksStub,
  projects,
  projectMemberships,
  organizationMemberships,
} from '../db/schema/index.js';
import { inArray } from 'drizzle-orm';
import { hasOrgRole } from '@bigbluebam/permissions';
import { ForbiddenError, NotFoundError, ValidationError } from '../lib/errors.js';
import { slugify } from '../lib/slug.js';

export type DiagramRow = typeof blueprintDiagrams.$inferSelect;

/**
 * The caller's org-level standing. Org admins/owners and SuperUsers can see
 * every 'project'-visibility diagram in their org even when they are not a
 * member of its project. Nobody outside the creator and the collaborator
 * list sees a 'private' diagram.
 */
export interface AccessActor {
  role?: string | null;
  is_superuser?: boolean;
}

function isOrgAdmin(actor?: AccessActor): boolean {
  return !!actor && (actor.is_superuser === true || actor.role === 'admin' || actor.role === 'owner');
}

export interface ListDiagramsFilter {
  project_id?: string;
  diagram_type?: string;
  starred_by?: string;
  include_archived?: boolean;
}

export async function listDiagrams(
  orgId: string,
  userId: string,
  filter: ListDiagramsFilter,
  actor?: AccessActor,
) {
  const whereParts = [eq(blueprintDiagrams.org_id, orgId)];
  if (!filter.include_archived) {
    whereParts.push(eq(blueprintDiagrams.is_archived, false));
  }
  if (filter.project_id) {
    whereParts.push(eq(blueprintDiagrams.project_id, filter.project_id));
  }
  if (filter.diagram_type) {
    whereParts.push(eq(blueprintDiagrams.diagram_type, filter.diagram_type));
  }
  let rows = await db
    .select()
    .from(blueprintDiagrams)
    .where(and(...whereParts))
    .orderBy(desc(blueprintDiagrams.updated_at))
    .limit(500);

  if (filter.starred_by) {
    const stars = await db
      .select({ diagram_id: blueprintStars.diagram_id })
      .from(blueprintStars)
      .where(eq(blueprintStars.user_id, filter.starred_by));
    const starred = new Set(stars.map((s) => s.diagram_id));
    rows = rows.filter((r) => starred.has(r.id));
  }

  // Drop diagrams the caller cannot see (the same rule as assertCanRead),
  // for the starred list as much as for the full list.
  return await filterReadable(rows, userId, actor);
}

/** Keep only the diagrams the user can read (see assertCanRead). */
async function filterReadable(
  rows: DiagramRow[],
  userId: string,
  actor?: AccessActor,
): Promise<DiagramRow[]> {
  const needsCheck = rows.filter((r) => restrictedFor(r, userId, actor));
  if (needsCheck.length === 0) return rows;

  const collabs = await db
    .select({ diagram_id: blueprintCollaborators.diagram_id })
    .from(blueprintCollaborators)
    .where(eq(blueprintCollaborators.user_id, userId));
  const collabSet = new Set(collabs.map((c) => c.diagram_id));

  let memberProjects = new Set<string>();
  if (needsCheck.some((r) => r.visibility === 'project')) {
    const memberships = await db
      .select({ project_id: projectMemberships.project_id })
      .from(projectMemberships)
      .where(eq(projectMemberships.user_id, userId));
    memberProjects = new Set(memberships.map((m) => m.project_id));
  }

  return rows.filter((r) => {
    if (!restrictedFor(r, userId, actor)) return true;
    if (collabSet.has(r.id)) return true;
    return r.visibility === 'project' && r.project_id !== null && memberProjects.has(r.project_id);
  });
}

/**
 * True when reading the diagram needs a collaborator or project-membership
 * lookup. Organization-wide diagrams, project diagrams with no project, the
 * creator's own diagrams and (for project diagrams) org admins never do.
 */
function restrictedFor(diagram: DiagramRow, userId: string, actor?: AccessActor): boolean {
  if (diagram.created_by === userId) return false;
  if (diagram.visibility === 'private') return true;
  if (diagram.visibility === 'project') {
    if (diagram.project_id === null) return false;
    return !isOrgAdmin(actor);
  }
  return false;
}

/** A project_id on a diagram must name a project in the same org. */
async function assertProjectInOrg(orgId: string, projectId: string | null | undefined) {
  if (!projectId) return;
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.org_id, orgId)))
    .limit(1);
  if (!project) throw new NotFoundError('Project not found');
}

export async function getDiagram(orgId: string, diagramId: string): Promise<DiagramRow> {
  const [row] = await db
    .select()
    .from(blueprintDiagrams)
    .where(and(eq(blueprintDiagrams.id, diagramId), eq(blueprintDiagrams.org_id, orgId)))
    .limit(1);
  if (!row) throw new NotFoundError('Diagram not found');
  return row;
}

export async function getDiagramGraph(orgId: string, diagramId: string) {
  const diagram = await getDiagram(orgId, diagramId);
  const [nodes, edges] = await Promise.all([
    db.select().from(blueprintNodes).where(eq(blueprintNodes.diagram_id, diagramId)),
    db.select().from(blueprintEdges).where(eq(blueprintEdges.diagram_id, diagramId)),
  ]);
  return { diagram, nodes, edges };
}

export interface CreateDiagramInput {
  name: string;
  description?: string;
  project_id?: string | null;
  diagram_type?: string;
  layout_algorithm?: string;
  visibility?: 'organization' | 'project' | 'private';
  canvas_settings?: Record<string, unknown>;
  layout_options?: Record<string, unknown>;
  template_id?: string;
}

export async function createDiagram(
  orgId: string,
  userId: string,
  input: CreateDiagramInput,
): Promise<DiagramRow> {
  await assertProjectInOrg(orgId, input.project_id);
  const slug = input.name ? slugify(input.name) : null;
  const [row] = await db
    .insert(blueprintDiagrams)
    .values({
      org_id: orgId,
      project_id: input.project_id ?? null,
      created_by: userId,
      name: input.name,
      slug,
      description: input.description ?? null,
      diagram_type: input.diagram_type ?? 'flowchart',
      layout_algorithm: input.layout_algorithm ?? 'layered',
      layout_options: (input.layout_options ?? {}) as Record<string, unknown>,
      canvas_settings: (input.canvas_settings ?? {}) as Record<string, unknown>,
      visibility: input.visibility ?? 'project',
    })
    .returning();
  return row!;
}

export interface UpdateDiagramInput {
  name?: string;
  description?: string | null;
  project_id?: string | null;
  diagram_type?: string;
  layout_algorithm?: string;
  layout_options?: Record<string, unknown>;
  canvas_settings?: Record<string, unknown>;
  visibility?: 'organization' | 'project' | 'private';
}

export async function updateDiagram(
  orgId: string,
  diagramId: string,
  input: UpdateDiagramInput,
): Promise<DiagramRow> {
  await getDiagram(orgId, diagramId);
  if (input.project_id !== undefined) await assertProjectInOrg(orgId, input.project_id);
  const patch: Record<string, unknown> = { updated_at: new Date() };
  for (const key of [
    'name',
    'description',
    'project_id',
    'diagram_type',
    'layout_algorithm',
    'layout_options',
    'canvas_settings',
    'visibility',
  ] as const) {
    const value = input[key];
    if (value !== undefined) patch[key] = value;
  }
  if (input.name !== undefined) patch.slug = slugify(input.name);
  const [row] = await db
    .update(blueprintDiagrams)
    .set(patch)
    .where(and(eq(blueprintDiagrams.id, diagramId), eq(blueprintDiagrams.org_id, orgId)))
    .returning();
  if (!row) throw new NotFoundError('Diagram not found');
  return row;
}

export async function archiveDiagram(orgId: string, diagramId: string) {
  const [row] = await db
    .update(blueprintDiagrams)
    .set({ is_archived: true, updated_at: new Date() })
    .where(and(eq(blueprintDiagrams.id, diagramId), eq(blueprintDiagrams.org_id, orgId)))
    .returning();
  if (!row) throw new NotFoundError('Diagram not found');
  return row;
}

// ─── Versions ──────────────────────────────────────────────────────────

export async function listVersions(orgId: string, diagramId: string) {
  await getDiagram(orgId, diagramId);
  return await db
    .select()
    .from(blueprintDiagramVersions)
    .where(eq(blueprintDiagramVersions.diagram_id, diagramId))
    .orderBy(desc(blueprintDiagramVersions.version_number));
}

export async function snapshotVersion(
  orgId: string,
  diagramId: string,
  userId: string,
  label: string | null,
) {
  const graph = await getDiagramGraph(orgId, diagramId);
  const versionRows = (await db.execute(
    sql`SELECT COALESCE(MAX(version_number), 0) + 1 AS next_version
        FROM blueprint_diagram_versions
        WHERE diagram_id = ${diagramId}`,
  )) as unknown as Array<{ next_version: number }>;
  const nextVersion = versionRows[0]?.next_version ?? 1;
  const [row] = await db
    .insert(blueprintDiagramVersions)
    .values({
      diagram_id: diagramId,
      version_number: nextVersion,
      label,
      snapshot: graph as unknown as Record<string, unknown>,
      created_by: userId,
    })
    .returning();
  return row!;
}

export async function restoreVersion(orgId: string, diagramId: string, versionNumber: number) {
  await getDiagram(orgId, diagramId);
  const [version] = await db
    .select()
    .from(blueprintDiagramVersions)
    .where(
      and(
        eq(blueprintDiagramVersions.diagram_id, diagramId),
        eq(blueprintDiagramVersions.version_number, versionNumber),
      ),
    )
    .limit(1);
  if (!version) throw new NotFoundError('Version not found');
  const snap = version.snapshot as unknown as {
    diagram?: Partial<DiagramRow>;
    nodes: Array<typeof blueprintNodes.$inferInsert>;
    edges: Array<typeof blueprintEdges.$inferInsert>;
  };
  await db.transaction(async (tx) => {
    await tx.delete(blueprintEdges).where(eq(blueprintEdges.diagram_id, diagramId));
    await tx.delete(blueprintNodes).where(eq(blueprintNodes.diagram_id, diagramId));
    // The snapshot is JSONB, so its `created_at` / `updated_at` come back as
    // ISO strings. Re-inserting them straight into timestamp columns makes
    // Drizzle call `.toISOString()` on a string and throw, so we drop those
    // server-managed fields and let `defaultNow()` re-stamp them. We KEEP each
    // row's original `id`: nodes and edges are restored together, and edges
    // reference node ids, so the ids must survive for the wiring to resolve.
    if (snap.nodes.length > 0) {
      await tx.insert(blueprintNodes).values(
        snap.nodes.map(({ created_at, updated_at, ...n }) => ({ ...n, diagram_id: diagramId })),
      );
    }
    if (snap.edges.length > 0) {
      await tx.insert(blueprintEdges).values(
        snap.edges.map(({ created_at, updated_at, ...e }) => ({ ...e, diagram_id: diagramId })),
      );
    }
    await tx
      .update(blueprintDiagrams)
      .set({ updated_at: new Date() })
      .where(eq(blueprintDiagrams.id, diagramId));
  });
  return await getDiagramGraph(orgId, diagramId);
}

// ─── Stars ─────────────────────────────────────────────────────────────

export async function starDiagram(orgId: string, userId: string, diagramId: string) {
  await getDiagram(orgId, diagramId);
  await db
    .insert(blueprintStars)
    .values({ diagram_id: diagramId, user_id: userId })
    .onConflictDoNothing();
}

export async function unstarDiagram(orgId: string, userId: string, diagramId: string) {
  await getDiagram(orgId, diagramId);
  await db
    .delete(blueprintStars)
    .where(and(eq(blueprintStars.diagram_id, diagramId), eq(blueprintStars.user_id, userId)));
}

// ─── Collaborators ─────────────────────────────────────────────────────

export async function listCollaborators(orgId: string, diagramId: string) {
  await getDiagram(orgId, diagramId);
  return await db
    .select()
    .from(blueprintCollaborators)
    .where(eq(blueprintCollaborators.diagram_id, diagramId));
}

/** A collaborator must be a user of the diagram's org. */
async function assertUserInOrg(orgId: string, userId: string) {
  const [membership] = await db
    .select({ id: organizationMemberships.id })
    .from(organizationMemberships)
    .where(and(eq(organizationMemberships.user_id, userId), eq(organizationMemberships.org_id, orgId)))
    .limit(1);
  // Membership only: users.org_id is the home org, never membership.
  if (!membership) throw new ValidationError('User is not a member of this organization');
}

export async function addCollaborator(
  orgId: string,
  diagramId: string,
  userId: string,
  role: 'owner' | 'editor' | 'commenter' | 'viewer',
) {
  await getDiagram(orgId, diagramId);
  await assertUserInOrg(orgId, userId);
  const [row] = await db
    .insert(blueprintCollaborators)
    .values({ diagram_id: diagramId, user_id: userId, role })
    .onConflictDoUpdate({
      target: [blueprintCollaborators.diagram_id, blueprintCollaborators.user_id],
      set: { role },
    })
    .returning();
  return row!;
}

export async function removeCollaborator(orgId: string, diagramId: string, userId: string) {
  await getDiagram(orgId, diagramId);
  await db
    .delete(blueprintCollaborators)
    .where(
      and(
        eq(blueprintCollaborators.diagram_id, diagramId),
        eq(blueprintCollaborators.user_id, userId),
      ),
    );
}

// ─── Comments ──────────────────────────────────────────────────────────

export async function listComments(orgId: string, diagramId: string) {
  await getDiagram(orgId, diagramId);
  return await db
    .select()
    .from(blueprintComments)
    .where(eq(blueprintComments.diagram_id, diagramId))
    .orderBy(blueprintComments.created_at);
}

export async function addComment(
  orgId: string,
  diagramId: string,
  authorId: string,
  body: string,
  bodyPlain: string | null,
  nodeId: string | null,
) {
  await getDiagram(orgId, diagramId);
  if (nodeId) {
    // A comment can only be anchored to a node of the same diagram.
    const [node] = await db
      .select({ id: blueprintNodes.id })
      .from(blueprintNodes)
      .where(and(eq(blueprintNodes.id, nodeId), eq(blueprintNodes.diagram_id, diagramId)))
      .limit(1);
    if (!node) throw new NotFoundError('Node not found');
  }
  const [row] = await db
    .insert(blueprintComments)
    .values({
      diagram_id: diagramId,
      node_id: nodeId,
      author_id: authorId,
      body,
      body_plain: bodyPlain,
    })
    .returning();
  return row!;
}

export async function updateComment(
  orgId: string,
  diagramId: string,
  commentId: string,
  patch: { body?: string; body_plain?: string | null; resolved?: boolean },
  editorId?: string,
) {
  await getDiagram(orgId, diagramId);
  if (editorId !== undefined && (patch.body !== undefined || patch.body_plain !== undefined)) {
    // Only the author rewrites a comment's text; anyone who can comment may
    // resolve or reopen it.
    const [existing] = await db
      .select({ author_id: blueprintComments.author_id })
      .from(blueprintComments)
      .where(and(eq(blueprintComments.id, commentId), eq(blueprintComments.diagram_id, diagramId)))
      .limit(1);
    if (!existing) throw new NotFoundError('Comment not found');
    if (existing.author_id !== editorId) {
      throw new ForbiddenError('Only the author can edit this comment');
    }
  }
  const update: Record<string, unknown> = {};
  if (patch.body !== undefined) {
    update.body = patch.body;
    update.edited_at = new Date();
  }
  if (patch.body_plain !== undefined) update.body_plain = patch.body_plain;
  if (patch.resolved !== undefined) update.resolved = patch.resolved;
  const [row] = await db
    .update(blueprintComments)
    .set(update)
    .where(
      and(eq(blueprintComments.id, commentId), eq(blueprintComments.diagram_id, diagramId)),
    )
    .returning();
  if (!row) throw new NotFoundError('Comment not found');
  return row;
}

// ─── Promote graph to Bam tasks (cross-product) ────────────────────────
//
// Returns the structured plan for converting an entire Blueprint diagram
// into a set of Bam tasks plus parent/child links matching the graph's
// edges. Doesn't actually create anything — the caller (SPA or agent)
// executes the plan via the existing Bam endpoints / MCP tools. This
// keeps task attribution correct (the caller's session creates each
// task, not a service account) and lets the SPA show a progress bar
// without inventing a streaming API.
//
// Edge direction convention:
//   - 'source-parent' (default): edge `A -> B` means A is the parent of
//     B. Matches mindmaps, decision trees, and most flowcharts where the
//     arrow points from broader to narrower work.
//   - 'target-parent': edge `A -> B` means B is the parent of A. Useful
//     for dependency graphs where the arrow points from downstream
//     ("blocked by") to upstream ("blocks").
//   - 'none': skip the parent-link step entirely. Just create the tasks.

export interface PromoteGraphPlanInput {
  project_id: string;
  phase_id?: string | null;
  sprint_id?: string | null;
  edge_direction?: 'source-parent' | 'target-parent' | 'none';
  include_archived?: boolean;
}

export interface PromoteGraphPlanResult {
  diagram_id: string;
  project_id: string;
  edge_direction: 'source-parent' | 'target-parent' | 'none';
  /** One entry per node — the payload to POST to /projects/:id/tasks. */
  tasks_to_create: Array<{
    blueprint_node_id: string;
    payload: {
      title: string;
      description: string | null;
      phase_id: string | null;
      sprint_id: string | null;
      priority: 'medium';
    };
    /** If the node already has ref_entity_type='bam.task', the caller
     *  can skip creating a new task and use this existing id instead. */
    existing_task_id: string | null;
  }>;
  /** One entry per edge that should produce a parent/child link. The
   *  caller resolves blueprint_node_id → task_id via the tasks_to_create
   *  mapping (or existing_task_id when already linked) and then calls
   *  POST /tasks/<child_task_id>/parents { parent_task_id }. */
  parent_links_to_create: Array<{
    source_edge_id: string;
    child_blueprint_node_id: string;
    parent_blueprint_node_id: string;
  }>;
  /** Total count for the UI progress bar. */
  total_steps: number;
}

export async function planPromoteGraph(
  orgId: string,
  diagramId: string,
  input: PromoteGraphPlanInput,
): Promise<PromoteGraphPlanResult> {
  await getDiagram(orgId, diagramId);
  const direction = input.edge_direction ?? 'source-parent';

  const [nodes, edges] = await Promise.all([
    db.select().from(blueprintNodes).where(eq(blueprintNodes.diagram_id, diagramId)),
    db.select().from(blueprintEdges).where(eq(blueprintEdges.diagram_id, diagramId)),
  ]);

  // Verify which already-linked tasks actually still exist in Bam. A
  // node can carry a stale ref_entity_id if its companion task was
  // deleted from Bam after the link was set up. We treat those as
  // "needs re-creation" so the user isn't left with dangling pointers.
  const candidateTaskIds = nodes
    .filter((n) => n.ref_entity_type === 'bam.task' && n.ref_entity_id)
    .map((n) => n.ref_entity_id as string);
  const liveTaskIds = new Set<string>();
  if (candidateTaskIds.length > 0) {
    // Only tasks in this org's projects count as live links.
    const rows = await db
      .select({ id: tasksStub.id })
      .from(tasksStub)
      .innerJoin(projects, eq(tasksStub.project_id, projects.id))
      .where(and(inArray(tasksStub.id, candidateTaskIds), eq(projects.org_id, orgId)));
    for (const r of rows) liveTaskIds.add(r.id);
  }

  const tasks_to_create = nodes.map((n) => ({
    blueprint_node_id: n.id,
    payload: {
      title: n.label || 'Untitled',
      description: n.description,
      phase_id: input.phase_id ?? null,
      sprint_id: input.sprint_id ?? null,
      priority: 'medium' as const,
    },
    existing_task_id:
      n.ref_entity_type === 'bam.task' && n.ref_entity_id && liveTaskIds.has(n.ref_entity_id)
        ? n.ref_entity_id
        : null,
  }));

  const parent_links_to_create =
    direction === 'none'
      ? []
      : edges.map((e) => {
          const parent = direction === 'source-parent' ? e.source_node_id : e.target_node_id;
          const child = direction === 'source-parent' ? e.target_node_id : e.source_node_id;
          return {
            source_edge_id: e.id,
            child_blueprint_node_id: child,
            parent_blueprint_node_id: parent,
          };
        });

  return {
    diagram_id: diagramId,
    project_id: input.project_id,
    edge_direction: direction,
    tasks_to_create,
    parent_links_to_create,
    total_steps: tasks_to_create.length + parent_links_to_create.length,
  };
}

// ─── Visibility check used by every per-diagram route ───────────────────

//
// A user's access to a diagram in the caller's org is one level:
//   none < viewer < commenter < editor < owner
//   viewer     read
//   commenter  read and comment
//   editor     read, comment and edit (nodes, edges, versions, archive)
//   owner      editor, and manage (collaborators, visibility, project)
//
// How a user gets a level:
//   - The creator is owner.
//   - private: the collaborator role only.
//   - organization, or project with no project: every org member is editor.
//   - project: members of its project and org admins/owners/SuperUsers are
//     editor. Anyone else gets in only through a collaborator row, at that
//     row's role.
//   - On any non-private diagram an 'owner' collaborator, an org
//     admin/owner/SuperUser and an admin of the diagram's project are owner.
//   - Otherwise the higher of the audience level and the collaborator role.
//   - The caller's org role caps all of the above: an org Viewer reads and
//     comments at most ('commenter'), and a Guest reads at most ('viewer'),
//     whatever their collaborator row, project role or authorship says.
//     Editing and managing take the Member role or higher, as with every
//     other app's writes.

export type DiagramAccessLevel = 'none' | 'viewer' | 'commenter' | 'editor' | 'owner';

const LEVEL_RANK: Record<DiagramAccessLevel, number> = {
  none: 0,
  viewer: 1,
  commenter: 2,
  editor: 3,
  owner: 4,
};

function levelFromRole(role: string | null): DiagramAccessLevel {
  if (role === 'owner' || role === 'editor' || role === 'commenter' || role === 'viewer') return role;
  return 'none';
}

function higher(a: DiagramAccessLevel, b: DiagramAccessLevel): DiagramAccessLevel {
  return LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b;
}

async function collaboratorRole(diagramId: string, userId: string): Promise<string | null> {
  const [collab] = await db
    .select({ role: blueprintCollaborators.role })
    .from(blueprintCollaborators)
    .where(
      and(
        eq(blueprintCollaborators.diagram_id, diagramId),
        eq(blueprintCollaborators.user_id, userId),
      ),
    )
    .limit(1);
  return collab ? collab.role : null;
}

/** The user's role in the project ('admin', 'member', ...), or null. */
async function projectRole(projectId: string, userId: string): Promise<string | null> {
  const [membership] = await db
    .select({ role: projectMemberships.role })
    .from(projectMemberships)
    .where(and(eq(projectMemberships.project_id, projectId), eq(projectMemberships.user_id, userId)))
    .limit(1);
  if (!membership) return null;
  return membership.role ?? 'member';
}

/** The user's access level on a diagram already loaded for the caller's org. */
export async function accessLevelFor(
  diagram: DiagramRow,
  userId: string,
  actor?: AccessActor,
): Promise<DiagramAccessLevel> {
  const level = await uncappedAccessLevel(diagram, userId, actor);
  if (!actor || hasOrgRole(actor, 'member')) return level;
  // An org Viewer reads and comments, as the built-in Viewer role does in
  // every app; anything below Viewer reads at most (the routes refuse a
  // Guest before this runs).
  const cap: DiagramAccessLevel = hasOrgRole(actor, 'viewer') ? 'commenter' : 'viewer';
  return LEVEL_RANK[level] > LEVEL_RANK[cap] ? cap : level;
}

/** The level from authorship, collaborator row and audience, before the org-role cap. */
async function uncappedAccessLevel(
  diagram: DiagramRow,
  userId: string,
  actor?: AccessActor,
): Promise<DiagramAccessLevel> {
  if (diagram.created_by === userId) return 'owner';
  const collab = levelFromRole(await collaboratorRole(diagram.id, userId));
  if (diagram.visibility === 'private') return collab;

  const role = diagram.project_id ? await projectRole(diagram.project_id, userId) : null;
  if (isOrgAdmin(actor) || role === 'admin' || collab === 'owner') return 'owner';

  let audience: DiagramAccessLevel = 'none';
  if (diagram.visibility !== 'project' || diagram.project_id === null) audience = 'editor';
  else if (role !== null) audience = 'editor';
  return higher(audience, collab);
}

async function requireLevel(
  orgId: string,
  userId: string,
  diagramId: string,
  actor: AccessActor | undefined,
  needed: DiagramAccessLevel,
  message: string,
): Promise<DiagramRow> {
  const diagram = await getDiagram(orgId, diagramId);
  const level = await accessLevelFor(diagram, userId, actor);
  if (level === 'none') throw new ForbiddenError('You do not have access to this diagram');
  if (LEVEL_RANK[level] < LEVEL_RANK[needed]) throw new ForbiddenError(message);
  return diagram;
}

export async function assertCanRead(
  orgId: string,
  userId: string,
  diagramId: string,
  actor?: AccessActor,
) {
  return requireLevel(orgId, userId, diagramId, actor, 'viewer', 'You do not have access to this diagram');
}

export async function assertCanComment(
  orgId: string,
  userId: string,
  diagramId: string,
  actor?: AccessActor,
) {
  return requireLevel(
    orgId,
    userId,
    diagramId,
    actor,
    'commenter',
    'You do not have comment access to this diagram',
  );
}

export async function assertCanEdit(
  orgId: string,
  userId: string,
  diagramId: string,
  actor?: AccessActor,
) {
  return requireLevel(orgId, userId, diagramId, actor, 'editor', 'You do not have edit access to this diagram');
}

/**
 * Archiving hides a diagram from the default list for everyone. The caller
 * needs edit access, and must be the diagram's creator or an org admin or
 * owner (or a SuperUser).
 */
export async function assertCanArchive(
  orgId: string,
  userId: string,
  diagramId: string,
  isOrgAdmin: boolean,
  actor?: AccessActor,
) {
  const diagram = await assertCanEdit(orgId, userId, diagramId, actor);
  if (!isOrgAdmin && diagram.created_by !== userId) {
    throw new ForbiddenError('Only the diagram creator or an org admin or owner can archive this diagram');
  }
  return diagram;
}

export async function assertCanManage(
  orgId: string,
  userId: string,
  diagramId: string,
  actor?: AccessActor,
) {
  return requireLevel(
    orgId,
    userId,
    diagramId,
    actor,
    'owner',
    'Only the diagram owner can change who has access',
  );
}

/**
 * The diagram plus what the caller may do with it, for GET /diagrams/:id.
 * Throws like assertCanRead when the caller cannot read it.
 */
export async function getDiagramWithAccess(
  orgId: string,
  userId: string,
  diagramId: string,
  actor?: AccessActor,
) {
  const diagram = await getDiagram(orgId, diagramId);
  const level = await accessLevelFor(diagram, userId, actor);
  if (level === 'none') throw new ForbiddenError('You do not have access to this diagram');
  return {
    ...diagram,
    my_access: {
      level,
      can_comment: LEVEL_RANK[level] >= LEVEL_RANK.commenter,
      can_edit: LEVEL_RANK[level] >= LEVEL_RANK.editor,
      can_manage: level === 'owner',
    },
  };
}
