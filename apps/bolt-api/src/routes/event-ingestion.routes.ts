import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { timingSafeEqual } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { eq, and, asc } from 'drizzle-orm';
import { env } from '../env.js';
import { db } from '../db/index.js';
import {
  boltAutomations,
  boltConditions,
  boltExecutions,
} from '../db/schema/index.js';
import { evaluateConditions, type ConditionDef } from '../services/condition-engine.js';
// §12 Wave 5 bolt observability
import { detectCatalogDrift } from '../services/catalog-drift-detector.js';
// §20 Wave 5 webhooks
import { dispatchToSubscribedRunners } from '../services/webhook-dispatch-hook.js';
import {
  createEventVisibilityChecker,
  eventProjectId,
  projectScopeMatches,
} from '../services/event-visibility.js';
import { Queue } from 'bullmq';
import type Redis from 'ioredis';

// ---------------------------------------------------------------------------
// Input schema
// ---------------------------------------------------------------------------

const ingestEventSchema = z.object({
  event_type: z.string().min(1).max(60),
  source: z.enum([
    'bam',
    'banter',
    'beacon',
    'brief',
    'helpdesk',
    'schedule',
    'bond',
    'blast',
    'board',
    'bench',
    'bearing',
    'bill',
    'book',
    'blank',
    'platform',
  ]),
  payload: z.record(z.unknown()),
  org_id: z.string().uuid(),
  project_id: z.string().uuid().optional(),
  actor_id: z.string().uuid().optional(),
  actor_type: z.enum(['user', 'agent', 'system']).optional(),
  chain_depth: z.number().int().min(0).max(100).optional().default(0),
});

// ---------------------------------------------------------------------------
// Internal auth middleware
// ---------------------------------------------------------------------------

// Compares UTF-8 bytes, not string length: Node decodes header bytes
// 0x80-0xFF as latin1, so a header can match the secret's character count
// while its UTF-8 encoding is longer, and timingSafeEqual throws on unequal
// buffer lengths.
function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

async function requireInternalSecret(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const configuredSecret = env.INTERNAL_SERVICE_SECRET;

  if (!configuredSecret) {
    // Fail closed: with no secret configured no caller can authenticate.
    // The boot check reports the missing key (internal_addresses readiness).
    return reply.status(503).send({
      error: {
        code: 'INTERNAL_AUTH_UNCONFIGURED',
        message: 'Internal service secret is not configured on this Bolt API instance',
        details: [],
        request_id: request.id,
      },
    });
  }

  const providedSecret = request.headers['x-internal-secret'] as string | undefined;

  if (!providedSecret || !timingSafeStringEqual(providedSecret, configuredSecret)) {
    return reply.status(401).send({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Invalid or missing X-Internal-Secret header',
        details: [],
        request_id: request.id,
      },
    });
  }
}

// ---------------------------------------------------------------------------
// Lazy BullMQ queue
// ---------------------------------------------------------------------------

let _executeQueue: Queue | null = null;

function getExecuteQueue(redisInstance: Redis): Queue {
  if (!_executeQueue) {
    _executeQueue = new Queue('bolt-execute', { connection: redisInstance });
  }
  return _executeQueue;
}

// ---------------------------------------------------------------------------
// Route plugin
// ---------------------------------------------------------------------------

export default async function eventIngestionRoutes(fastify: FastifyInstance) {
  // POST /events/ingest — accept events from other BigBlueBam services
  fastify.post(
    '/events/ingest',
    {
      config: { rateLimit: { max: 500, timeWindow: '1 minute' } },
      preHandler: [requireInternalSecret],
    },
    async (request, reply) => {
      const event = ingestEventSchema.parse(request.body);
      const eventId = randomUUID();

      request.log.info(
        { eventId, source: event.source, event_type: event.event_type, org_id: event.org_id },
        'Ingesting bolt event',
      );

      // §12 Wave 5 bolt observability: fire-and-forget catalog drift detector.
      // If the ingested (source, event_type) is not in the static catalog and
      // no drift has been fired for this pair in the last 24h, emit a
      // platform `catalog.drift_detected` event. Never awaited: must not slow
      // or fail the ingest path.
      void detectCatalogDrift(
        fastify.redis,
        {
          source: event.source,
          eventType: event.event_type,
          eventId,
          orgId: event.org_id,
          actorId: event.actor_id,
        },
        request.log,
      ).catch(() => {
        // swallowed: detector has its own logging
      });

      // One visibility checker per event, shared by automations and agent
      // runner webhooks: each consumer only gets events its user may read
      // (services/event-visibility.ts).
      const visibilityInput = {
        source: event.source,
        eventType: event.event_type,
        payload: event.payload,
        projectId: event.project_id ?? null,
      };
      const visibility = createEventVisibilityChecker({
        orgId: event.org_id,
        event: visibilityInput,
        logger: request.log,
      });
      const projectId = eventProjectId(visibilityInput);

      // §20 Wave 5 webhooks: fan the event out to any agent runner that
      // has a matching webhook subscription. Runs in parallel with rule
      // evaluation; failures are swallowed inside the helper so the
      // primary ingest flow is unaffected.
      void dispatchToSubscribedRunners(
        fastify.redis,
        {
          orgId: event.org_id,
          eventId,
          source: event.source,
          eventType: event.event_type,
          payload: event.payload,
          projectId: event.project_id ?? null,
          visibility,
        },
        request.log,
      ).catch(() => {
        // swallowed: helper has its own logging
      });

      // 1. Find matching enabled automations for this trigger
      const matchingAutomations = await db
        .select({
          // Same table-as-field cast used across other upsert/select sites
          // under @bigbluebam/db-stubs; drizzle's typed returning/select
          // does not accept a full table ref without an explicit SQL cast.
          automation: boltAutomations as unknown as import('drizzle-orm').SQL<typeof boltAutomations.$inferSelect>,
        })
        .from(boltAutomations)
        .where(
          and(
            eq(boltAutomations.org_id, event.org_id),
            eq(boltAutomations.enabled, true),
            // event.source widens to include 'platform' which the bolt
            // automations enum does not list. Narrow to any for the eq
            // call; platform-scoped events simply won't match any
            // automation row at runtime.
            // biome-ignore lint/suspicious/noExplicitAny: see comment above
            eq(boltAutomations.trigger_source, event.source as any),
            eq(boltAutomations.trigger_event, event.event_type),
          ),
        );

      if (matchingAutomations.length === 0) {
        return reply.send({
          data: {
            event_id: eventId,
            matched: 0,
            executions: [],
          },
        });
      }

      const executionResults: Array<{
        automation_id: string;
        automation_name: string;
        execution_id: string | null;
        status: 'queued' | 'skipped';
        reason?: string;
      }> = [];

      const redisClient = fastify.redis;
      const executeQueue = getExecuteQueue(redisClient);

      // Skipped executions record which event they skipped, not its payload.
      const skippedTriggerEvent = {
        _event_id: eventId,
        _source: event.source,
        _event_type: event.event_type,
        _payload_omitted: true,
      };

      // Ask about every owner and author up front, a few at a time, so the
      // loop below reads cached answers rather than waiting on one
      // preflight after another.
      await visibility.prewarm(
        matchingAutomations
          .filter(({ automation }) => projectScopeMatches(automation.project_id, projectId))
          .flatMap(({ automation }) => [
            automation.created_by,
            automation.actions_updated_by ?? automation.created_by,
          ]),
      );

      let considered = 0;
      for (const { automation } of matchingAutomations) {
        // 1a. A project-scoped automation ignores events from other projects.
        if (!projectScopeMatches(automation.project_id, projectId)) continue;

        // 1b. Only run (and record) the automation for events its owner and
        // the person its actions run as may both read. Nothing is stored for
        // an event they cannot see, not even a skipped row.
        const askers = new Set([
          automation.created_by,
          automation.actions_updated_by ?? automation.created_by,
        ]);
        let ownerCanSee = true;
        for (const userId of askers) {
          if (!(await visibility.userCanSeeEvent(userId))) {
            ownerCanSee = false;
            break;
          }
        }
        if (!ownerCanSee) continue;
        considered++;

        // 2. Check chain depth (loop prevention)
        if (event.chain_depth && event.chain_depth >= automation.max_chain_depth) {
          // Log as skipped execution
          const [skippedExec] = await db
            .insert(boltExecutions)
            .values({
              automation_id: automation.id,
              status: 'skipped',
              trigger_event: skippedTriggerEvent,
              event_id: eventId,
              conditions_met: false,
              condition_log: null,
              evaluation_trace: [{
                rule_id: automation.id,
                rule_name: automation.name,
                matched: false,
                conditions: [],
                actions: [],
                skip_reason: 'max_chain_depth_exceeded',
              }],
              error_message: `Skipped: max chain depth (${automation.max_chain_depth}) exceeded at depth ${event.chain_depth}`,
              completed_at: new Date(),
              duration_ms: 0,
            })
            .returning();

          executionResults.push({
            automation_id: automation.id,
            automation_name: automation.name,
            execution_id: skippedExec!.id,
            status: 'skipped',
            reason: 'max_chain_depth_exceeded',
          });
          continue;
        }

        // 3. Check rate limiting
        const rateKey = `bolt:rate:${automation.id}:hour`;
        const cooldownKey = `bolt:cooldown:${automation.id}`;

        // Check cooldown
        const cooldownActive = await redisClient.exists(cooldownKey);
        if (cooldownActive) {
          const [skippedExec] = await db
            .insert(boltExecutions)
            .values({
              automation_id: automation.id,
              status: 'skipped',
              trigger_event: skippedTriggerEvent,
              event_id: eventId,
              conditions_met: false,
              evaluation_trace: [{
                rule_id: automation.id,
                rule_name: automation.name,
                matched: false,
                conditions: [],
                actions: [],
                skip_reason: 'cooldown_active',
              }],
              error_message: 'Skipped: cooldown period active',
              completed_at: new Date(),
              duration_ms: 0,
            })
            .returning();

          executionResults.push({
            automation_id: automation.id,
            automation_name: automation.name,
            execution_id: skippedExec!.id,
            status: 'skipped',
            reason: 'cooldown_active',
          });
          continue;
        }

        // Check hourly rate limit
        const currentCount = await redisClient.incr(rateKey);
        if (currentCount === 1) {
          await redisClient.expire(rateKey, 3600);
        }
        if (currentCount > automation.max_executions_per_hour) {
          const [skippedExec] = await db
            .insert(boltExecutions)
            .values({
              automation_id: automation.id,
              status: 'skipped',
              trigger_event: skippedTriggerEvent,
              event_id: eventId,
              conditions_met: false,
              evaluation_trace: [{
                rule_id: automation.id,
                rule_name: automation.name,
                matched: false,
                conditions: [],
                actions: [],
                skip_reason: 'rate_limited',
              }],
              error_message: `Skipped: rate limit exceeded (${automation.max_executions_per_hour}/hour)`,
              completed_at: new Date(),
              duration_ms: 0,
            })
            .returning();

          executionResults.push({
            automation_id: automation.id,
            automation_name: automation.name,
            execution_id: skippedExec!.id,
            status: 'skipped',
            reason: 'rate_limited',
          });
          continue;
        }

        // 4. Load conditions for this automation
        const conditions = await db
          .select()
          .from(boltConditions)
          .where(eq(boltConditions.automation_id, automation.id))
          .orderBy(asc(boltConditions.sort_order));

        // 5. Evaluate conditions against event payload
        const fullPayload: Record<string, unknown> = {
          event: event.payload,
          actor: {
            id: event.actor_id,
            type: event.actor_type ?? 'system',
          },
        };

        let conditionsMet = true;
        let conditionLog: unknown = null;

        if (conditions.length > 0) {
          const conditionDefs: ConditionDef[] = conditions.map((c) => ({
            field: c.field,
            operator: c.operator as ConditionDef['operator'],
            value: c.value,
            logic_group: (c.logic_group ?? 'and') as ConditionDef['logic_group'],
          }));

          const evalResult = evaluateConditions(conditionDefs, fullPayload);
          conditionsMet = evalResult.passed;
          conditionLog = evalResult.log;
        }

        // Also check trigger_filter if present
        if (conditionsMet && automation.trigger_filter) {
          const filter = automation.trigger_filter as Record<string, unknown>;
          for (const [key, expectedValue] of Object.entries(filter)) {
            const parts = key.split('.');
            let actual: unknown = event.payload;
            for (const part of parts) {
              if (actual === null || actual === undefined || typeof actual !== 'object') {
                actual = undefined;
                break;
              }
              actual = (actual as Record<string, unknown>)[part];
            }
            if (String(actual) !== String(expectedValue)) {
              conditionsMet = false;
              break;
            }
          }
        }

        if (!conditionsMet) {
          // A skipped execution keeps which conditions failed, but not the
          // values read from the event (the payload is not stored for
          // skipped runs).
          const skippedConditionLog = Array.isArray(conditionLog)
            ? (conditionLog as Array<{
                field: string;
                operator: string;
                expected: unknown;
                actual: unknown;
                result: boolean;
              }>).map((c) => ({
                field: c.field,
                operator: c.operator,
                expected: c.expected,
                actual: null,
                result: c.result,
                actual_omitted: true,
              }))
            : conditionLog;
          const traceConditions = Array.isArray(skippedConditionLog)
            ? skippedConditionLog.map((c) => ({
                condition_id: null,
                operator: c.operator,
                field: c.field,
                result: c.result,
                actual: null,
                expected: c.expected,
              }))
            : [];
          const [skippedExec] = await db
            .insert(boltExecutions)
            .values({
              automation_id: automation.id,
              status: 'skipped',
              trigger_event: skippedTriggerEvent,
              event_id: eventId,
              conditions_met: false,
              condition_log: skippedConditionLog,
              evaluation_trace: [{
                rule_id: automation.id,
                rule_name: automation.name,
                matched: false,
                conditions: traceConditions,
                actions: [],
                skip_reason: 'conditions_not_met',
              }],
              error_message: 'Conditions not met',
              completed_at: new Date(),
              duration_ms: 0,
            })
            .returning();

          executionResults.push({
            automation_id: automation.id,
            automation_name: automation.name,
            execution_id: skippedExec!.id,
            status: 'skipped',
            reason: 'conditions_not_met',
          });
          continue;
        }

        // 6. Create execution record as 'running'
        const traceConditionsRunning = Array.isArray(conditionLog)
          ? (conditionLog as Array<{
              field: string;
              operator: string;
              expected: unknown;
              actual: unknown;
              result: boolean;
            }>).map((c) => ({
              condition_id: null,
              operator: c.operator,
              field: c.field,
              result: c.result,
              actual: c.actual,
              expected: c.expected,
            }))
          : [];
        const [execution] = await db
          .insert(boltExecutions)
          .values({
            automation_id: automation.id,
            status: 'running',
            trigger_event: { ...event.payload, _event_id: eventId, _source: event.source, _event_type: event.event_type },
            event_id: eventId,
            conditions_met: true,
            condition_log: conditionLog,
            // §12 Wave 5 bolt observability: seed evaluation_trace with the
            // condition outcomes; the worker does not extend this field, so
            // action entries are reconstructed by the trace service from
            // bolt_execution_steps at read time.
            evaluation_trace: [{
              rule_id: automation.id,
              rule_name: automation.name,
              matched: true,
              conditions: traceConditionsRunning,
              actions: [],
            }],
          })
          .returning();

        // 7. Set cooldown if configured
        if (automation.cooldown_seconds > 0) {
          await redisClient.set(cooldownKey, '1', 'EX', automation.cooldown_seconds);
        }

        // 8. Update last_executed_at
        await db
          .update(boltAutomations)
          .set({ last_executed_at: new Date() })
          .where(eq(boltAutomations.id, automation.id));

        // 9. Enqueue BullMQ job for execution
        await executeQueue.add(
          'bolt-execute',
          {
            execution_id: execution!.id,
            automation_id: automation.id,
            event_payload: event.payload,
            event_source: event.source,
            event_type: event.event_type,
            org_id: event.org_id,
            actor_id: event.actor_id,
            actor_type: event.actor_type ?? 'system',
            chain_depth: event.chain_depth ?? 0,
            template_strict: automation.template_strict === true,
          },
          {
            attempts: 1, // Bolt handles retries at the action step level, not job level
            removeOnComplete: 1000,
            removeOnFail: 5000,
          },
        );

        executionResults.push({
          automation_id: automation.id,
          automation_name: automation.name,
          execution_id: execution!.id,
          status: 'queued',
        });
      }

      return reply.send({
        data: {
          event_id: eventId,
          matched: considered,
          executions: executionResults,
        },
      });
    },
  );
}
