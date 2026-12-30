import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { requireAuth } from '../plugins/auth.js';
import { db } from '../db/index.js';
import { projects } from '../db/schema/projects.js';
import * as llmService from '../services/llm-provider.service.js';
import { validateExternalUrl } from '../lib/url-validator.js';

/**
 * Who may add, change, delete or test an LLM provider: org owners and org
 * admins for organization and project scope, SuperUsers for every scope.
 * The service additionally limits system-scope rows to SuperUsers and
 * other rows to the caller's org. Checked directly in every write route so
 * the rule holds whatever mode requireCan runs in.
 */
function canManageProviders(user: { role: string; is_superuser: boolean }): boolean {
  return user.is_superuser || user.role === 'admin' || user.role === 'owner';
}

async function requireProviderManager(request: FastifyRequest, reply: FastifyReply) {
  if (!request.user) {
    return reply.status(401).send({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Authentication required',
        details: [],
        request_id: request.id,
      },
    });
  }
  if (!canManageProviders(request.user)) {
    return reply.status(403).send({
      error: {
        code: 'FORBIDDEN',
        message: 'Only organization owners and admins can manage LLM providers',
        details: [],
        request_id: request.id,
      },
    });
  }
}

const createSchema = z.object({
  scope: z.enum(['system', 'organization', 'project']),
  organization_id: z.string().uuid().optional().nullable(),
  project_id: z.string().uuid().optional().nullable(),
  name: z.string().min(1).max(100),
  provider_type: z.enum(['anthropic', 'openai', 'openai_compatible']),
  model_id: z.string().min(1).max(200),
  api_endpoint: z.string().url().max(2048).optional().nullable(),
  api_key: z.string().min(1).max(500),
  max_tokens: z.number().int().min(1).max(1000000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  is_default: z.boolean().optional(),
  enabled: z.boolean().optional(),
  max_requests_per_hour: z.number().int().min(1).max(100000).optional(),
  max_tokens_per_hour: z.number().int().min(1).max(100000000).optional(),
});

const updateSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  provider_type: z.enum(['anthropic', 'openai', 'openai_compatible']).optional(),
  model_id: z.string().min(1).max(200).optional(),
  api_endpoint: z.string().url().max(2048).optional().nullable(),
  api_key: z.string().min(1).max(500).optional(),
  max_tokens: z.number().int().min(1).max(1000000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  is_default: z.boolean().optional(),
  enabled: z.boolean().optional(),
  max_requests_per_hour: z.number().int().min(1).max(100000).optional(),
  max_tokens_per_hour: z.number().int().min(1).max(100000000).optional(),
});

export default async function llmProviderRoutes(fastify: FastifyInstance) {
  // -----------------------------------------------------------------------
  // GET /llm-providers — List providers visible to the user
  // -----------------------------------------------------------------------
  fastify.get(
    '/llm-providers',
    { preHandler: [requireAuth, fastify.requireCan('bam.llm_provider.list')] },
    async (request, reply) => {
      const { project_id } = request.query as { project_id?: string };
      const data = await llmService.listProviders(
        request.user!.org_id,
        project_id,
        request.user!.is_superuser,
      );
      return reply.send({ data });
    },
  );

  // -----------------------------------------------------------------------
  // POST /llm-providers — Create a provider
  // -----------------------------------------------------------------------
  fastify.post(
    '/llm-providers',
    {
      preHandler: [requireAuth, requireProviderManager, fastify.requireCan('bam.llm_provider.create')],
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const body = createSchema.parse(request.body);

      // Scope-based authorization
      if (body.scope === 'system' && !request.user!.is_superuser) {
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'Only SuperUsers can create system-level LLM providers',
            details: [],
            request_id: request.id,
          },
        });
      }

      if (body.scope === 'organization') {
        if (!request.user!.is_superuser && !['admin', 'owner'].includes(request.user!.role)) {
          return reply.status(403).send({
            error: {
              code: 'FORBIDDEN',
              message: 'Only organization admins can create org-level LLM providers',
              details: [],
              request_id: request.id,
            },
          });
        }
      }

      if (body.scope === 'project') {
        if (!body.project_id) {
          return reply.status(400).send({
            error: {
              code: 'VALIDATION_ERROR',
              message: 'project_id is required for project-scope providers',
              details: [{ field: 'project_id', issue: 'required' }],
              request_id: request.id,
            },
          });
        }
        if (!request.user!.is_superuser && !['admin', 'owner'].includes(request.user!.role)) {
          return reply.status(403).send({
            error: {
              code: 'FORBIDDEN',
              message: 'Only project admins can create project-level LLM providers',
              details: [],
              request_id: request.id,
            },
          });
        }
      }

      // SSRF protection: validate api_endpoint if provided (BAM-021)
      if (body.api_endpoint) {
        const urlCheck = validateExternalUrl(body.api_endpoint, { operatorExemption: 'llm' });
        if (!urlCheck.safe) {
          return reply.status(400).send({
            error: {
              code: 'VALIDATION_ERROR',
              message: `Invalid api_endpoint: ${urlCheck.reason}`,
              details: [{ field: 'api_endpoint', issue: urlCheck.reason }],
              request_id: request.id,
            },
          });
        }
      }

      // openai_compatible requires an endpoint
      if (body.provider_type === 'openai_compatible' && !body.api_endpoint) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'api_endpoint is required for openai_compatible providers',
            details: [{ field: 'api_endpoint', issue: 'required for openai_compatible' }],
            request_id: request.id,
          },
        });
      }

      // The owning org comes from the caller, never from the body, unless the
      // caller is a SuperUser. A project-scope provider belongs to the
      // project's org, and that must be the caller's org.
      let organizationId: string | null;
      if (body.scope === 'system') {
        organizationId = null;
      } else if (body.scope === 'project') {
        const [project] = await db
          .select({ org_id: projects.org_id })
          .from(projects)
          .where(eq(projects.id, body.project_id!))
          .limit(1);
        if (!project || (!request.user!.is_superuser && project.org_id !== request.user!.org_id)) {
          return reply.status(404).send({
            error: {
              code: 'NOT_FOUND',
              message: 'Project not found',
              details: [{ field: 'project_id', issue: 'not found' }],
              request_id: request.id,
            },
          });
        }
        organizationId = project.org_id;
      } else if (request.user!.is_superuser) {
        organizationId = body.organization_id ?? request.user!.org_id;
      } else {
        organizationId = request.user!.org_id;
      }

      const createData = {
        ...body,
        organization_id: organizationId,
        project_id: body.scope === 'project' ? body.project_id : null,
        temperature: body.temperature !== undefined ? String(body.temperature) : undefined,
      };

      const provider = await llmService.createProvider(createData, request.user!.id);
      return reply.status(201).send({ data: provider });
    },
  );

  // -----------------------------------------------------------------------
  // GET /llm-providers/resolve — Resolve effective provider for context
  // -----------------------------------------------------------------------
  fastify.get(
    '/llm-providers/resolve',
    { preHandler: [requireAuth, fastify.requireCan('bam.llm_provider_resolve.list')] },
    async (request, reply) => {
      const { project_id } = request.query as { project_id?: string };
      const provider = await llmService.resolveProvider(
        request.user!.org_id,
        project_id,
      );

      if (!provider) {
        return reply.send({
          data: null,
          message: 'No LLM provider configured. Ask your organization administrator to set up an AI provider in Settings.',
        });
      }

      return reply.send({ data: provider });
    },
  );

  // -----------------------------------------------------------------------
  // GET /llm-providers/:id — Get provider detail
  // -----------------------------------------------------------------------
  fastify.get<{ Params: { id: string } }>(
    '/llm-providers/:id',
    { preHandler: [requireAuth, fastify.requireCan('bam.llm_provider.get')] },
    async (request, reply) => {
      const provider = await llmService.getProvider(
        request.params.id,
        request.user!.org_id,
        request.user!.is_superuser,
      );

      if (!provider) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'LLM provider not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      return reply.send({ data: provider });
    },
  );

  // -----------------------------------------------------------------------
  // PATCH /llm-providers/:id — Update provider
  // -----------------------------------------------------------------------
  fastify.patch<{ Params: { id: string } }>(
    '/llm-providers/:id',
    {
      preHandler: [
        requireAuth,
        requireProviderManager,
        fastify.requireCan('bam.llm_provider.update'),
      ],
    },
    async (request, reply) => {
      const body = updateSchema.parse(request.body);

      // SSRF protection: validate api_endpoint if provided (BAM-021)
      if (body.api_endpoint) {
        const urlCheck = validateExternalUrl(body.api_endpoint, { operatorExemption: 'llm' });
        if (!urlCheck.safe) {
          return reply.status(400).send({
            error: {
              code: 'VALIDATION_ERROR',
              message: `Invalid api_endpoint: ${urlCheck.reason}`,
              details: [{ field: 'api_endpoint', issue: urlCheck.reason }],
              request_id: request.id,
            },
          });
        }
      }

      let updated: Awaited<ReturnType<typeof llmService.updateProvider>>;
      try {
        updated = await llmService.updateProvider(
          request.params.id,
          {
            ...body,
            temperature: body.temperature !== undefined ? String(body.temperature) : undefined,
          },
          request.user!.id,
          request.user!.org_id,
          request.user!.is_superuser,
        );
      } catch (err) {
        // The stored key is only ever sent to the host it was entered for.
        // Pointing the provider somewhere else needs the key typed again.
        if (err instanceof llmService.ApiKeyRequiredError) {
          return reply.status(400).send({
            error: {
              code: 'VALIDATION_ERROR',
              message: err.message,
              details: [{ field: 'api_key', issue: 'required when the endpoint changes' }],
              request_id: request.id,
            },
          });
        }
        throw err;
      }

      if (!updated) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'LLM provider not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      return reply.send({ data: updated });
    },
  );

  // -----------------------------------------------------------------------
  // DELETE /llm-providers/:id — Delete provider
  // -----------------------------------------------------------------------
  fastify.delete<{ Params: { id: string } }>(
    '/llm-providers/:id',
    {
      preHandler: [requireAuth, requireProviderManager, fastify.requireCan('bam.llm_provider.delete')],
    },
    async (request, reply) => {
      const deleted = await llmService.deleteProvider(
        request.params.id,
        request.user!.org_id,
        request.user!.is_superuser,
      );

      if (!deleted) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'LLM provider not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      return reply.send({ data: { success: true } });
    },
  );

  // -----------------------------------------------------------------------
  // POST /llm-providers/:id/test — Test provider connectivity
  // -----------------------------------------------------------------------
  fastify.post<{ Params: { id: string } }>(
    '/llm-providers/:id/test',
    {
      preHandler: [
        requireAuth,
        requireProviderManager,
        fastify.requireCan('bam.llm_provider_test.create'),
      ],
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const result = await llmService.testProvider(
        request.params.id,
        request.user!.org_id,
        request.user!.is_superuser,
      );

      if (!result.success && result.message === 'Provider not found') {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'LLM provider not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      if (!result.success && result.message === 'Forbidden') {
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'You do not have permission to test this provider',
            details: [],
            request_id: request.id,
          },
        });
      }

      return reply.send({ data: result });
    },
  );
}
