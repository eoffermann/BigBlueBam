import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, desc, eq, getTableColumns, gte, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { apiKeyAllowsProject } from '@bigbluebam/shared';
import { db } from '../db/index.js';
import { activityLog } from '../db/schema/activity-log.js';
import { agentRunners } from '../db/schema/agent-runners.js';
import { projectMemberships } from '../db/schema/project-memberships.js';
import { projects } from '../db/schema/projects.js';
import { users } from '../db/schema/users.js';
import { requireAuth, type AuthUser } from '../plugins/auth.js';
import { shadowOnly } from '../middleware/dual-read.js';
import { isOrgMember } from '../services/org-membership.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Agent identity / audit / heartbeat routes (AGENTIC_TODO §10, Wave 1).
 *
 * Surface:
 *   POST /v1/agents/heartbeat       (service-account only — upsert agent_runners)
 *   POST /v1/agents/self-report     (service-account only — append activity_log)
 *   GET  /v1/agents/:id/audit       (any authed user; agent/service targets in the caller's
 *                                    org only; rows limited to projects the caller can see)
 *   GET  /v1/agents                 (any authed user — list runners in caller's org)
 *
 * Canonical "is this caller a service account?" check goes through
 * `request.user.kind === 'service'`. The legacy bbam_svc_ key-prefix check
 * is no longer authoritative post-migration 0127; the users.kind column is.
 */

const heartbeatSchema = z.object({
  runner_name: z.string().min(1).max(200),
  version: z.string().max(100).optional(),
  capabilities: z.array(z.string().min(1).max(200)).max(256).optional(),
});

const selfReportSchema = z.object({
  summary: z.string().min(1).max(4000),
  metrics: z.record(z.unknown()).optional(),
  project_id: z.string().uuid(),
});

function requireServiceKind(request: FastifyRequest, reply: FastifyReply): boolean {
  const user = request.user as AuthUser | null;
  if (!user) {
    reply.status(401).send({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Authentication required',
        details: [],
        request_id: request.id,
      },
    });
    return false;
  }
  if (user.kind !== 'service') {
    reply.status(403).send({
      error: {
        code: 'NOT_A_SERVICE_ACCOUNT',
        message: 'This endpoint requires a service-account caller (users.kind = service)',
        details: [],
        request_id: request.id,
      },
    });
    return false;
  }
  return true;
}

export default async function agentRoutes(fastify: FastifyInstance) {
  // ────────────────────────────────────────────────────────────────────
  // POST /v1/agents/heartbeat
  // ────────────────────────────────────────────────────────────────────
  fastify.post(
    '/v1/agents/heartbeat',
    // Touches only the caller's own runner row, so a project-restricted
    // key may call it (MCP's always-permitted agent_heartbeat tool).
    { preHandler: [requireAuth], config: { projectRestrictedKeyAllowed: true } },
    async (request, reply) => {
      if (!requireServiceKind(request, reply)) return;

      const parsed = heartbeatSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid heartbeat payload',
            details: parsed.error.issues.map((i) => ({
              field: i.path.join('.'),
              issue: i.message,
            })),
            request_id: request.id,
          },
        });
      }

      const user = request.user!;
      const { runner_name, version, capabilities } = parsed.data;
      const now = new Date();

      // Upsert by user_id. The unique index on agent_runners(user_id) means
      // one row per service-account user; heartbeats overwrite the existing
      // row's mutable fields while preserving first_seen_at and id.
      const existing = await db
        .select()
        .from(agentRunners)
        .where(eq(agentRunners.user_id, user.id))
        .limit(1);

      let row;
      if (existing.length > 0) {
        const updated = await db
          .update(agentRunners)
          .set({
            name: runner_name,
            version: version ?? null,
            capabilities: capabilities ?? existing[0]!.capabilities,
            last_heartbeat_at: now,
            updated_at: now,
            // Intentionally do NOT touch org_id — the service account is
            // pinned to whatever org it was created under; a heartbeat
            // never changes that.
          })
          .where(eq(agentRunners.user_id, user.id))
          .returning();
        row = updated[0]!;
      } else {
        const inserted = await db
          .insert(agentRunners)
          .values({
            org_id: user.active_org_id,
            user_id: user.id,
            name: runner_name,
            version: version ?? null,
            capabilities: capabilities ?? [],
            last_heartbeat_at: now,
            first_seen_at: now,
          })
          .returning();
        row = inserted[0]!;
      }

      return reply.send({ data: row });
    },
  );

  // ────────────────────────────────────────────────────────────────────
  // POST /v1/agents/self-report
  // ────────────────────────────────────────────────────────────────────
  //
  // Resolved open question 1: project_id is REQUIRED. The platform intentionally
  // does not create sentinel projects and does not make activity_log.project_id
  // nullable; a caller that needs to self-report must pick a project to scope it
  // under.
  fastify.post(
    '/v1/agents/self-report',
    {
      preHandler: [requireAuth, shadowOnly('bam.agent_self_report.create')],
      // The body names the project; a project-restricted key is held to
      // its projects below.
      config: { projectRestrictedKeyAllowed: true },
    },
    async (request, reply) => {
      if (!requireServiceKind(request, reply)) return;

      const parsed = selfReportSchema.safeParse(request.body);
      if (!parsed.success) {
        const hasProject = parsed.error.issues.some((i) => i.path.join('.') === 'project_id');
        return reply.status(400).send({
          error: {
            code: hasProject ? 'PROJECT_ID_REQUIRED' : 'VALIDATION_ERROR',
            message: hasProject
              ? 'project_id is required for agent self-report (no sentinel projects in Wave 1)'
              : 'Invalid self-report payload',
            details: parsed.error.issues.map((i) => ({
              field: i.path.join('.'),
              issue: i.message,
            })),
            request_id: request.id,
          },
        });
      }

      const user = request.user!;
      const { summary, metrics, project_id } = parsed.data;

      if (!apiKeyAllowsProject(user.api_key_project_ids, project_id)) {
        return reply.status(403).send({
          error: {
            code: 'API_KEY_PROJECT_RESTRICTED',
            message: 'This API key is limited to specific projects and cannot report into this one.',
            details: [],
            request_id: request.id,
          },
        });
      }

      const [entry] = await db
        .insert(activityLog)
        .values({
          project_id,
          actor_id: user.id,
          actor_type: 'service',
          action: 'agent.self_report',
          details: {
            summary,
            ...(metrics ? { metrics } : {}),
          },
        })
        .returning();

      return reply.status(201).send({ data: entry });
    },
  );

  // ────────────────────────────────────────────────────────────────────
  // GET /v1/agents/:agent_user_id/audit
  // ────────────────────────────────────────────────────────────────────
  //
  // Resolved open question 2: Wave 1 scope is activity_log only. Bond/helpdesk/
  // banter/ticket activity are separate tables and a unified audit view is
  // Wave 2 work.
  // TODO (Wave 2): fan out and merge ticket_activity_log, bond_activities,
  // brief activity, etc., into a normalized stream.
  fastify.get<{
    Params: { agent_user_id: string };
    Querystring: { since?: string; limit?: string; cursor?: string };
  }>(
    '/v1/agents/:agent_user_id/audit',
    { preHandler: [requireAuth, shadowOnly('bam.agent_audit.get')] },
    async (request, reply) => {
      const caller = request.user!;
      const callerOrgId = caller.active_org_id;
      const { agent_user_id } = request.params;

      const notFound = () =>
        reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Agent user not found',
            details: [],
            request_id: request.id,
          },
        });

      if (!UUID_RE.test(agent_user_id)) return notFound();

      // The target must be an agent or service account. Human users are not
      // audited here: their activity is read through the activity views,
      // which apply the caller's own visibility. This is a 404 rather than
      // a 403 so the response does not disclose which accounts exist.
      const targetRow = await db
        .select({ kind: users.kind })
        .from(users)
        .where(eq(users.id, agent_user_id))
        .limit(1);

      const target = targetRow[0];
      if (!target || (target.kind !== 'agent' && target.kind !== 'service')) {
        return notFound();
      }

      // Only rows in projects of the caller's active org, and for callers
      // who are not org admins, only projects the caller is a member of.
      const conditions = [
        eq(activityLog.actor_id, agent_user_id),
        eq(projects.org_id, callerOrgId),
      ];
      const seesAllProjects =
        caller.is_superuser || caller.role === 'owner' || caller.role === 'admin';
      if (!seesAllProjects) {
        conditions.push(
          sql`exists (select 1 from ${projectMemberships} where ${projectMemberships.project_id} = ${activityLog.project_id} and ${projectMemberships.user_id} = ${caller.id})`,
        );
      }

      // The agent must be a member of the caller's org, or have activity
      // in it that the caller can see. The second case keeps the audit
      // available after an agent is removed or decommissioned, which is
      // when an org most needs to review what it did. The rows themselves
      // are limited by the conditions above either way, so an agent from
      // another org with no activity here is still a 404.
      if (!(await isOrgMember(agent_user_id, callerOrgId))) {
        const anyVisible = await db
          .select({ id: activityLog.id })
          .from(activityLog)
          .innerJoin(projects, eq(projects.id, activityLog.project_id))
          .where(and(...conditions))
          .limit(1);
        if (anyVisible.length === 0) return notFound();
      }

      const parsedLimit = request.query.limit ? Number.parseInt(request.query.limit, 10) : 50;
      const limit = Math.min(
        Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 50,
        200,
      );

      if (request.query.since) {
        const sinceDate = new Date(request.query.since);
        if (!Number.isNaN(sinceDate.getTime())) {
          conditions.push(gte(activityLog.created_at, sinceDate));
        }
      }
      if (request.query.cursor) {
        const cursorDate = new Date(request.query.cursor);
        if (!Number.isNaN(cursorDate.getTime())) {
          conditions.push(lt(activityLog.created_at, cursorDate));
        }
      }

      const rows = await db
        .select(getTableColumns(activityLog))
        .from(activityLog)
        .innerJoin(projects, eq(projects.id, activityLog.project_id))
        .where(and(...conditions))
        .orderBy(desc(activityLog.created_at), desc(activityLog.id))
        .limit(limit + 1);

      const hasMore = rows.length > limit;
      const data = hasMore ? rows.slice(0, limit) : rows;
      const nextCursor =
        hasMore && data.length > 0
          ? data[data.length - 1]!.created_at.toISOString()
          : null;

      return reply.send({
        data,
        meta: {
          next_cursor: nextCursor,
          has_more: hasMore,
        },
      });
    },
  );

  // ────────────────────────────────────────────────────────────────────
  // GET /v1/agents
  // ────────────────────────────────────────────────────────────────────
  //
  // Any authenticated user can list runners in their active org. Liveness
  // filtering (last_heartbeat_at within TTL) is a Wave 2 addition — for now
  // we expose the raw timestamp and let callers decide.
  fastify.get(
    '/v1/agents',
    { preHandler: [requireAuth, shadowOnly('bam.agent.list')] },
    async (request, reply) => {
      const orgId = request.user!.active_org_id;

      const rows = await db
        .select()
        .from(agentRunners)
        .where(eq(agentRunners.org_id, orgId))
        .orderBy(sql`${agentRunners.last_heartbeat_at} DESC NULLS LAST`);

      return reply.send({ data: rows });
    },
  );
}
