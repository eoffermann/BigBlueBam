import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../plugins/auth.js';
import { requireAutomationAccess } from '../middleware/authorize.js';
import {
  accessUserOf,
  requireAutomationRunsAccess,
  requireRunHistoryRole,
  requireRunListRole,
} from '../lib/automation-access.js';
import * as executionService from '../services/execution.service.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const listExecutionsQuerySchema = z.object({
  status: z.string().optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export default async function executionRoutes(fastify: FastifyInstance) {
  // Run history (executions, their trigger events and step results) is shown
  // only to people allowed to see an automation's runs; see
  // lib/automation-access.ts. Viewers and guests are refused at the route,
  // except on the org-wide list (GET /executions), which viewers may call
  // and which comes back narrowed to the runs the caller may see.

  // GET /automations/:id/executions — List executions for an automation
  fastify.get<{ Params: { id: string } }>(
    '/automations/:id/executions',
    {
      preHandler: [
        requireAuth,
        requireRunHistoryRole(),
        fastify.requireCan('bolt.automation_execution.get'),
        requireAutomationAccess(),
        requireAutomationRunsAccess(),
      ],
    },
    async (request, reply) => {
      const query = listExecutionsQuerySchema.parse(request.query);
      const result = await executionService.listExecutions({
        automationId: (request as any).automation.id,
        orgId: request.user!.org_id,
        viewer: accessUserOf(request),
        status: query.status,
        cursor: query.cursor,
        limit: query.limit,
      });
      return reply.send(result);
    },
  );

  // GET /executions: org-wide execution list, read-only. Owner, Admin,
  // Member and Viewer may call it (the bolt.execution.list grant); guests
  // are refused. Org admins see every automation's runs; members see the
  // runs of automations they own or that run as them; viewers author no
  // automations, so their list holds no runs (automationRunsVisibleTo).
  fastify.get(
    '/executions',
    { preHandler: [requireAuth, requireRunListRole(), fastify.requireCan('bolt.execution.list')] },
    async (request, reply) => {
      const query = listExecutionsQuerySchema.parse(request.query);
      const result = await executionService.listOrgExecutions({
        orgId: request.user!.org_id,
        viewer: accessUserOf(request),
        status: query.status,
        cursor: query.cursor,
        limit: query.limit,
      });
      return reply.send(result);
    },
  );

  // GET /executions/:id — Get execution detail with steps
  fastify.get<{ Params: { id: string } }>(
    '/executions/:id',
    { preHandler: [requireAuth, requireRunHistoryRole(), fastify.requireCan('bolt.execution.get')] },
    async (request, reply) => {
      const { id } = request.params;
      if (!id || !UUID_REGEX.test(id)) {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message: 'Valid execution id is required',
            details: [],
            request_id: request.id,
          },
        });
      }

      // Returns null (404) unless the viewer may see the automation's runs.
      const execution = await executionService.getExecution(
        id,
        request.user!.org_id,
        accessUserOf(request),
      );
      if (!execution) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Execution not found',
            details: [],
            request_id: request.id,
          },
        });
      }
      return reply.send({ data: execution });
    },
  );

  // POST /executions/:id/retry — Retry a failed execution
  fastify.post<{ Params: { id: string } }>(
    '/executions/:id/retry',
    { preHandler: [requireAuth, requireRunHistoryRole(), fastify.requireCan('bolt.execution_retry.create')] },
    async (request, reply) => {
      const { id } = request.params;
      if (!id || !UUID_REGEX.test(id)) {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message: 'Valid execution id is required',
            details: [],
            request_id: request.id,
          },
        });
      }

      const execution = await executionService.retryExecution(
        id,
        request.user!.org_id,
        accessUserOf(request),
      );
      return reply.status(201).send({ data: execution });
    },
  );
}
