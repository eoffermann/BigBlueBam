import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { and, asc, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { helpdeskSettings } from '../db/schema/helpdesk-settings.js';
import { phases, projects } from '../db/schema/bbb-refs.js';
import { helpdeskAdminOrgId, requireHelpdeskAdmin } from '../lib/helpdesk-admin-auth.js';
import { settingsDefaultsInOrg } from '../lib/helpdesk-defaults.js';

const updateSettingsSchema = z.object({
  require_email_verification: z.boolean().optional(),
  allowed_email_domains: z.array(z.string()).optional(),
  default_project_id: z.string().uuid().nullable().optional(),
  default_phase_id: z.string().uuid().nullable().optional(),
  default_priority: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  categories: z.array(z.string()).optional(),
  welcome_message: z.string().nullable().optional(),
  auto_close_days: z.number().int().min(0).optional(),
  notify_on_status_change: z.boolean().optional(),
  notify_on_agent_reply: z.boolean().optional(),
});

type UpdateSettings = z.infer<typeof updateSettingsSchema>;

function validationError(
  request: FastifyRequest,
  reply: FastifyReply,
  details: Array<{ field: string; issue: string }>,
) {
  return reply.status(400).send({
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Invalid helpdesk settings',
      details,
      request_id: request.id,
    },
  });
}

/**
 * The default project and phase new tickets land in must belong to the org
 * whose helpdesk is being configured, and the phase must belong to the
 * default project when one is set. Returns the problems found (empty when
 * the values are acceptable).
 */
async function checkDefaultsBelongToOrg(
  orgId: string,
  data: UpdateSettings,
  existingProjectId: string | null,
): Promise<Array<{ field: string; issue: string }>> {
  const problems: Array<{ field: string; issue: string }> = [];

  if (data.default_project_id) {
    const [project] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, data.default_project_id), eq(projects.org_id, orgId)))
      .limit(1);
    if (!project) {
      problems.push({ field: 'default_project_id', issue: 'not a project in this organization' });
    }
  }

  if (data.default_phase_id) {
    const effectiveProjectId =
      data.default_project_id !== undefined ? data.default_project_id : existingProjectId;
    const [phase] = await db
      .select({ project_id: phases.project_id, org_id: projects.org_id })
      .from(phases)
      .innerJoin(projects, eq(projects.id, phases.project_id))
      .where(eq(phases.id, data.default_phase_id))
      .limit(1);
    if (!phase || phase.org_id !== orgId) {
      problems.push({ field: 'default_phase_id', issue: 'not a phase in this organization' });
    } else if (effectiveProjectId && phase.project_id !== effectiveProjectId) {
      problems.push({ field: 'default_phase_id', issue: 'not a phase of the default project' });
    }
  }

  return problems;
}

export default async function settingsRoutes(fastify: FastifyInstance) {
  // GET /helpdesk/public-settings: public, safe-to-expose fields only.
  // Used by the registration form and landing page; no auth required. The
  // org comes from X-Org-Slug; with no org named the defaults are returned.
  fastify.get('/helpdesk/public-settings', async (request, reply) => {
    const orgId = request.tenantContext?.orgId ?? null;
    const [settings] = orgId
      ? await db
          .select()
          .from(helpdeskSettings)
          .where(eq(helpdeskSettings.org_id, orgId))
          .limit(1)
      : [];

    if (!settings) {
      return reply.send({
        data: {
          require_email_verification: false,
          categories: [],
          welcome_message: null,
        },
      });
    }

    return reply.send({
      data: {
        require_email_verification: settings.require_email_verification,
        categories: settings.categories,
        welcome_message: settings.welcome_message,
      },
    });
  });

  // GET /helpdesk/settings: full config for the caller's org. Owners and
  // admins only (lib/helpdesk-admin-auth.ts decides which org that is).
  fastify.get('/helpdesk/settings', { preHandler: [requireHelpdeskAdmin] }, async (request, reply) => {
    const orgId = helpdeskAdminOrgId(request);
    const [settings] = await db
      .select()
      .from(helpdeskSettings)
      .where(eq(helpdeskSettings.org_id, orgId))
      .limit(1);

    if (!settings) {
      // Return defaults if no settings exist
      return reply.send({
        data: {
          org_id: orgId,
          require_email_verification: false,
          allowed_email_domains: [],
          default_project_id: null,
          default_phase_id: null,
          default_priority: 'medium',
          categories: [],
          welcome_message: null,
          auto_close_days: 0,
          notify_on_status_change: true,
          notify_on_agent_reply: true,
        },
      });
    }

    // A stored default project/phase that is not in this org (or a phase
    // outside the default project) reads as unset, so a form that saves the
    // values it was shown stays valid.
    return reply.send({ data: { ...settings, ...(await settingsDefaultsInOrg(settings)) } });
  });

  // PATCH /helpdesk/settings: update the caller's org config (owners and
  // admins only). Creates the org's row on its first save.
  fastify.patch('/helpdesk/settings', { preHandler: [requireHelpdeskAdmin] }, async (request, reply) => {
    const parsed = updateSettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      return validationError(
        request,
        reply,
        parsed.error.issues.map((i) => ({ field: i.path.join('.'), issue: i.message })),
      );
    }
    const data = parsed.data;
    const orgId = helpdeskAdminOrgId(request);

    const [existing] = await db
      .select()
      .from(helpdeskSettings)
      .where(eq(helpdeskSettings.org_id, orgId))
      .limit(1);

    const problems = await checkDefaultsBelongToOrg(
      orgId,
      data,
      (existing?.default_project_id as string | null | undefined) ?? null,
    );
    if (problems.length > 0) {
      return validationError(request, reply, problems);
    }

    if (existing) {
      const updates: Record<string, unknown> = {};
      if (data.require_email_verification !== undefined) updates.require_email_verification = data.require_email_verification;
      if (data.allowed_email_domains !== undefined) updates.allowed_email_domains = data.allowed_email_domains;
      if (data.default_project_id !== undefined) updates.default_project_id = data.default_project_id;
      if (data.default_phase_id !== undefined) updates.default_phase_id = data.default_phase_id;
      if (data.default_priority !== undefined) updates.default_priority = data.default_priority;
      if (data.categories !== undefined) updates.categories = data.categories;
      if (data.welcome_message !== undefined) updates.welcome_message = data.welcome_message;
      if (data.auto_close_days !== undefined) updates.auto_close_days = data.auto_close_days;
      if (data.notify_on_status_change !== undefined) updates.notify_on_status_change = data.notify_on_status_change;
      if (data.notify_on_agent_reply !== undefined) updates.notify_on_agent_reply = data.notify_on_agent_reply;

      if (Object.keys(updates).length === 0) {
        return reply.send({ data: existing });
      }

      const [updated] = await db
        .update(helpdeskSettings)
        .set(updates)
        .where(and(eq(helpdeskSettings.id, existing.id), eq(helpdeskSettings.org_id, orgId)))
        .returning();

      return reply.send({ data: updated });
    }

    const [created] = await db
      .insert(helpdeskSettings)
      .values({
        ...data,
        org_id: orgId,
        categories: data.categories ?? [],
        allowed_email_domains: data.allowed_email_domains ?? [],
      })
      .returning();

    return reply.status(201).send({ data: created });
  });

  // GET /helpdesk/admin/projects: list the caller's org projects with their
  // uuids, for admin surfaces that populate a "default project" picker.
  // Owners and admins only.
  fastify.get(
    '/helpdesk/admin/projects',
    { preHandler: [requireHelpdeskAdmin] },
    async (request, reply) => {
      const orgId = helpdeskAdminOrgId(request);
      const rows = await db
        .select({ id: projects.id, slug: projects.slug, name: projects.name })
        .from(projects)
        .where(and(eq(projects.org_id, orgId), eq(projects.is_archived, false)))
        .orderBy(asc(projects.name));

      return reply.send({ data: rows });
    },
  );
}
