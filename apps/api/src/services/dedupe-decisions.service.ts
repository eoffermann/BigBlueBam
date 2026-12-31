import { and, desc, eq, getTableColumns, gte, inArray, lte, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { dedupeDecisions } from '../db/schema/dedupe-decisions.js';
import { users } from '../db/schema/users.js';
import {
  type AskerVisibility,
  type VisibilityItem,
  SUPPORTED_ENTITY_TYPES,
  loadAskerVisibility,
} from './visibility.service.js';

/**
 * Cross-app dedupe-decision service (Wave 5 AGENTIC_TODO §7).
 *
 * Canonical ordered-pair semantics:
 *   - Every row stores (id_a, id_b) with id_a < id_b. Callers pass any
 *     two ids; this service sorts them before insert / lookup.
 *
 * Human-vs-agent precedence:
 *   - When an AGENT caller records a decision and a human has already
 *     recorded one for the same pair, the agent write is REJECTED with
 *     a `prior_decision` payload so the caller can surface the human
 *     verdict instead of quietly overwriting it.
 *   - Humans can always record (they overwrite via ON CONFLICT, since
 *     a human's updated decision supersedes whatever was there).
 *   - Service callers follow the human rule (overwrite) on the theory
 *     that service-account invocations come from deliberate ops flows.
 *
 * `dedupe_list_pending` is a friendly name for "show me pairs that are
 * not `not_duplicate` AND whose resurface_after has elapsed (or is
 * null meaning always pending review)". It's the inverse of the
 * suppression check the per-app find tools do. It returns only pairs
 * whose two entities the caller can see (see listPending).
 */

export const DEDUPE_DECISION_VALUES = ['duplicate', 'not_duplicate', 'needs_review'] as const;
export type DedupeDecisionValue = (typeof DEDUPE_DECISION_VALUES)[number];

export interface DedupeDecisionRow {
  id: string;
  org_id: string;
  entity_type: string;
  id_a: string;
  id_b: string;
  decision: DedupeDecisionValue;
  decided_by: string;
  decided_at: string;
  reason: string | null;
  confidence_at_decision: number | null;
  resurface_after: string | null;
  created_at: string;
}

export interface RecordDecisionInput {
  org_id: string;
  actor_user_id: string;
  /** Org admin, owner or SuperUser in org_id. */
  actor_is_org_admin: boolean;
  entity_type: string;
  id_a: string;
  id_b: string;
  decision: DedupeDecisionValue;
  reason?: string;
  confidence?: number;
  resurface_after?: Date | null;
}

export type RecordDecisionResult =
  | { ok: true; data: DedupeDecisionRow; created: boolean }
  | {
      ok: false;
      code: 'ORDERED_PAIR_EQUAL' | 'HUMAN_DECISION_EXISTS' | 'NOT_FOUND' | 'FORBIDDEN';
      status: 400 | 403 | 404 | 409;
      message: string;
      prior_decision?: DedupeDecisionRow;
    };

function canonicalPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

function rowToDto(row: typeof dedupeDecisions.$inferSelect): DedupeDecisionRow {
  return {
    id: row.id,
    org_id: row.org_id,
    entity_type: row.entity_type,
    id_a: row.id_a,
    id_b: row.id_b,
    decision: row.decision as DedupeDecisionValue,
    decided_by: row.decided_by,
    decided_at: row.decided_at.toISOString(),
    reason: row.reason,
    confidence_at_decision: row.confidence_at_decision !== null ? Number(row.confidence_at_decision) : null,
    resurface_after: row.resurface_after ? row.resurface_after.toISOString() : null,
    created_at: row.created_at.toISOString(),
  };
}

async function loadActorKind(userId: string): Promise<'human' | 'agent' | 'service' | null> {
  const [row] = await db
    .select({ kind: users.kind })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return (row?.kind as 'human' | 'agent' | 'service' | undefined) ?? null;
}

export async function recordDecision(
  input: RecordDecisionInput,
  attempt = 0,
): Promise<RecordDecisionResult> {
  if (input.id_a === input.id_b) {
    return {
      ok: false,
      code: 'ORDERED_PAIR_EQUAL',
      status: 400,
      message: 'Cannot record a dedupe decision where id_a equals id_b',
    };
  }

  const [idA, idB] = canonicalPair(input.id_a, input.id_b);
  const actorKind = await loadActorKind(input.actor_user_id);

  // Who may write, decided before anything about the pair is read, so a
  // refused writer learns nothing about prior decisions. The prior_decision
  // an agent can get back below is for this same pair, so it has passed the
  // same rule.
  if (isSupportedEntityType(input.entity_type)) {
    // The writer must see both entities in the active org. Refusals look
    // like a missing entity (404), so the route is no visibility oracle.
    const view = await loadAskerVisibility(input.actor_user_id, input.org_id);
    const seen = view
      ? await visibleKeys(view, [
          { entity_type: input.entity_type, entity_id: idA },
          { entity_type: input.entity_type, entity_id: idB },
        ])
      : new Set<string>();
    if (!seen.has(entityKey(input.entity_type, idA)) || !seen.has(entityKey(input.entity_type, idB))) {
      return { ok: false, code: 'NOT_FOUND', status: 404, message: 'Entity not found' };
    }
  } else if (!input.actor_is_org_admin && actorKind !== 'agent' && actorKind !== 'service') {
    // No visibility rule exists for this type: org admins and agent or
    // service accounts only.
    return {
      ok: false,
      code: 'FORBIDDEN',
      status: 403,
      message: 'Only org admins and agent or service accounts can record decisions for this entity type',
    };
  }

  // Probe for an existing row in the canonical ordering.
  const [existing] = await db
    .select()
    .from(dedupeDecisions)
    .where(
      and(
        eq(dedupeDecisions.org_id, input.org_id),
        eq(dedupeDecisions.entity_type, input.entity_type),
        eq(dedupeDecisions.id_a, idA),
        eq(dedupeDecisions.id_b, idB),
      ),
    )
    .limit(1);

  // Agent block: if a human already decided this pair, agents can't overwrite.
  if (existing && actorKind === 'agent') {
    const [priorActor] = await db
      .select({ kind: users.kind })
      .from(users)
      .where(eq(users.id, existing.decided_by))
      .limit(1);
    if (priorActor?.kind === 'human') {
      return {
        ok: false,
        code: 'HUMAN_DECISION_EXISTS',
        status: 409,
        message:
          'A human has already recorded a decision for this pair. Agents cannot overwrite human decisions.',
        prior_decision: rowToDto(existing),
      };
    }
  }

  if (existing) {
    const [updated] = await db
      .update(dedupeDecisions)
      .set({
        decision: input.decision,
        decided_by: input.actor_user_id,
        decided_at: new Date(),
        reason: input.reason ?? null,
        confidence_at_decision: input.confidence !== undefined ? String(input.confidence) : null,
        resurface_after: input.resurface_after ?? null,
      })
      .where(eq(dedupeDecisions.id, existing.id))
      .returning();
    if (!updated) {
      // Should not happen: the SELECT-and-check above confirmed the row
      // exists before we updated. Throw so caller surfaces a 500.
      throw new Error('dedupe-decisions update returned no row');
    }
    return { ok: true, data: rowToDto(updated), created: false };
  }

  const [inserted] = await db
    .insert(dedupeDecisions)
    .values({
      org_id: input.org_id,
      entity_type: input.entity_type,
      id_a: idA,
      id_b: idB,
      decision: input.decision,
      decided_by: input.actor_user_id,
      reason: input.reason ?? null,
      confidence_at_decision: input.confidence !== undefined ? String(input.confidence) : null,
      resurface_after: input.resurface_after ?? null,
    })
    // The same key as the probe above and uq_dedupe_org_pair (0425): one row
    // per pair per org.
    .onConflictDoNothing({
      target: [dedupeDecisions.org_id, dedupeDecisions.entity_type, dedupeDecisions.id_a, dedupeDecisions.id_b],
    })
    .returning();
  if (!inserted) {
    // A concurrent write in this org created the row between the probe and
    // the insert. Go round once more so it takes the update path, with the
    // agent-vs-human rule applied to that row.
    if (attempt === 0) return recordDecision(input, 1);
    throw new Error('dedupe-decisions insert returned no row');
  }
  return { ok: true, data: rowToDto(inserted), created: true };
}

export interface ListPendingInput {
  org_id: string;
  /** The caller; every returned pair has both entities visible to them. */
  asker_user_id: string;
  /**
   * Org admin, owner or SuperUser. Only they see pairs whose entity_type
   * the visibility service cannot check (not in SUPPORTED_ENTITY_TYPES).
   */
  asker_is_org_admin: boolean;
  entity_type?: string;
  since?: Date;
  limit?: number;
  /** next_cursor from a previous page. */
  cursor?: string;
}

export interface ListPendingResult {
  data: DedupeDecisionRow[];
  /** Pass back as `cursor` for the next page; null when there are no more rows. */
  next_cursor: string | null;
}

/** Smallest scan page, in rows. */
const SCAN_PAGE_MIN = 50;

/**
 * The most rows one pending request reads: max(2 * limit, 200). Each row
 * sends at most two entities to the visibility check, so a caller who can
 * see nothing costs at most 2 * budget checks before the request returns
 * an empty page with a cursor.
 */
export function pendingRowBudget(limit: number): number {
  return Math.max(2 * limit, 200);
}

interface PendingCursor {
  /** decided_at at full (microsecond) precision, as Postgres text. */
  t: string;
  id: string;
}

function encodeCursor(c: PendingCursor): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

export function decodePendingCursor(raw: string): PendingCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const { t, id } = parsed as Record<string, unknown>;
    if (typeof t !== 'string' || typeof id !== 'string') return null;
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(t)) return null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
    return { t, id };
  } catch {
    return null;
  }
}

function isSupportedEntityType(t: string): boolean {
  return (SUPPORTED_ENTITY_TYPES as readonly string[]).includes(t);
}

function entityKey(entityType: string, entityId: string): string {
  return `${entityType}:${entityId}`;
}

/**
 * The entityKey()s among `items` the view allows. Each distinct
 * (type, id) is sent to checkMany once.
 */
async function visibleKeys(view: AskerVisibility, items: VisibilityItem[]): Promise<Set<string>> {
  const distinct = new Map<string, VisibilityItem>();
  for (const it of items) distinct.set(entityKey(it.entity_type, it.entity_id), it);
  if (distinct.size === 0) return new Set();
  const unique = [...distinct.values()];
  const results = await view.checkMany(unique);
  const out = new Set<string>();
  unique.forEach((it, i) => {
    if (results[i]?.allowed === true) out.add(entityKey(it.entity_type, it.entity_id));
  });
  return out;
}

/**
 * Pending pairs the caller may see, newest first, keyset-paginated on
 * (decided_at, id). A pair is visible when the caller can see BOTH
 * entities (the caller's loadAskerVisibility view, loaded once, checked a
 * scan page at a time with one checkMany call). Pairs of an entity_type the
 * visibility service does not cover are visible to org admins only; for
 * everyone else they are filtered out in SQL. The scan keeps reading pages
 * until `limit` visible rows are found or pendingRowBudget(limit) rows have
 * been read; next_cursor resumes after the last row examined, so no row is
 * skipped or repeated. A page can therefore be empty while next_cursor is
 * not null.
 */
export async function listPending(input: ListPendingInput): Promise<ListPendingResult> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const scanPageSize = Math.max(limit, SCAN_PAGE_MIN);
  const now = new Date();

  if (input.entity_type && !input.asker_is_org_admin && !isSupportedEntityType(input.entity_type)) {
    return { data: [], next_cursor: null };
  }

  const conditions = [
    eq(dedupeDecisions.org_id, input.org_id),
    // "Pending" means either (a) marked needs_review, or (b) marked
    // duplicate / not_duplicate but the resurface window has elapsed.
    or(
      eq(dedupeDecisions.decision, 'needs_review'),
      and(
        sql`${dedupeDecisions.resurface_after} IS NOT NULL`,
        lte(dedupeDecisions.resurface_after, now),
      )!,
    )!,
  ];
  if (input.entity_type) {
    conditions.push(eq(dedupeDecisions.entity_type, input.entity_type));
  }
  if (input.since) {
    conditions.push(gte(dedupeDecisions.decided_at, input.since));
  }
  if (!input.asker_is_org_admin) {
    conditions.push(inArray(dedupeDecisions.entity_type, [...SUPPORTED_ENTITY_TYPES]));
  }

  let after = input.cursor ? decodePendingCursor(input.cursor) : null;
  if (input.cursor && !after) throw new Error('invalid dedupe pending cursor');

  // The caller's can_access view of the org, loaded once per request.
  const view = await loadAskerVisibility(input.asker_user_id, input.org_id);
  if (!view) return { data: [], next_cursor: null };

  const visible: DedupeDecisionRow[] = [];
  let lastExamined: PendingCursor | null = null;
  let exhausted = false;
  let rowsRead = 0;
  const rowBudget = pendingRowBudget(limit);

  while (visible.length < limit && !exhausted && rowsRead < rowBudget) {
    const take = Math.min(scanPageSize, rowBudget - rowsRead);
    const pageConditions = after
      ? [
          ...conditions,
          sql`(${dedupeDecisions.decided_at}, ${dedupeDecisions.id}) < (${after.t}::timestamptz, ${after.id}::uuid)`,
        ]
      : conditions;
    const rows = await db
      .select({
        ...getTableColumns(dedupeDecisions),
        decided_at_key: sql<string>`to_char(${dedupeDecisions.decided_at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(dedupeDecisions)
      .where(and(...pageConditions))
      .orderBy(desc(dedupeDecisions.decided_at), desc(dedupeDecisions.id))
      .limit(take);
    rowsRead += rows.length;
    if (rows.length < take) exhausted = true;

    const allowed = await visibleKeys(
      view,
      rows
        .filter((r) => isSupportedEntityType(r.entity_type))
        .flatMap((r) => [
          { entity_type: r.entity_type, entity_id: r.id_a },
          { entity_type: r.entity_type, entity_id: r.id_b },
        ]),
    );

    let consumed = 0;
    for (const row of rows) {
      consumed++;
      lastExamined = { t: row.decided_at_key, id: row.id };
      const ok = isSupportedEntityType(row.entity_type)
        ? allowed.has(entityKey(row.entity_type, row.id_a)) &&
          allowed.has(entityKey(row.entity_type, row.id_b))
        : input.asker_is_org_admin;
      if (ok) visible.push(rowToDto(row));
      if (visible.length >= limit) break;
    }
    // Stopped early inside the page: rows after this one remain.
    if (consumed < rows.length) exhausted = false;
    after = lastExamined;
  }

  return {
    data: visible,
    next_cursor: !exhausted && lastExamined ? encodeCursor(lastExamined) : null,
  };
}

export async function getDecision(
  orgId: string,
  entityType: string,
  idA: string,
  idB: string,
): Promise<DedupeDecisionRow | null> {
  const [a, b] = canonicalPair(idA, idB);
  const [row] = await db
    .select()
    .from(dedupeDecisions)
    .where(
      and(
        eq(dedupeDecisions.org_id, orgId),
        eq(dedupeDecisions.entity_type, entityType),
        eq(dedupeDecisions.id_a, a),
        eq(dedupeDecisions.id_b, b),
      ),
    )
    .limit(1);
  return row ? rowToDto(row) : null;
}

/**
 * Exported for tests.
 */
export const __test__ = {
  canonicalPair,
  loadActorKind,
};
