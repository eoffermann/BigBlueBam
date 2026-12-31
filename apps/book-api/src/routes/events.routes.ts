import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { isOrgAdminOrOwner, requireOrgRole } from '@bigbluebam/permissions';
import { requireAuth, requireScope } from '../plugins/auth.js';
import * as eventService from '../services/event.service.js';
import { publishBoltEvent } from '../lib/bolt-events.js';
import { enrichEvent, loadActor, loadOrg } from '../lib/bolt-enrich.js';

const createEventSchema = z.object({
  calendar_id: z.string().uuid(),
  title: z.string().min(1).max(500),
  description: z.string().max(5000).optional(),
  location: z.string().max(500).optional(),
  meeting_url: z.string().url().optional(),
  start_at: z.string().datetime(),
  end_at: z.string().datetime(),
  all_day: z.boolean().optional(),
  timezone: z.string().max(50).optional(),
  recurrence_rule: z.enum(['daily', 'weekly', 'biweekly', 'monthly']).optional(),
  recurrence_end_at: z.string().datetime().optional(),
  status: z.enum(['tentative', 'confirmed', 'cancelled']).optional(),
  visibility: z.enum(['free', 'busy', 'tentative', 'out_of_office']).optional(),
  linked_entity_type: z.enum(['bam_task', 'bond_deal', 'helpdesk_ticket']).optional(),
  linked_entity_id: z.string().uuid().optional(),
  attendees: z
    .array(
      z.object({
        user_id: z.string().uuid().optional(),
        email: z.string().email(),
        name: z.string().max(200).optional(),
        is_organizer: z.boolean().optional(),
      }),
    )
    .optional(),
});

const updateEventSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  description: z.string().max(5000).optional(),
  location: z.string().max(500).optional(),
  meeting_url: z.string().url().optional().nullable(),
  start_at: z.string().datetime().optional(),
  end_at: z.string().datetime().optional(),
  all_day: z.boolean().optional(),
  timezone: z.string().max(50).optional(),
  status: z.enum(['tentative', 'confirmed', 'cancelled']).optional(),
  visibility: z.enum(['free', 'busy', 'tentative', 'out_of_office']).optional(),
});

const rsvpSchema = z.object({
  response_status: z.enum(['accepted', 'declined', 'tentative']),
});

const listQuerySchema = z.object({
  calendar_ids: z.string().optional(), // comma-separated UUIDs
  start_after: z.string().datetime().optional(),
  start_before: z.string().datetime().optional(),
  status: z.string().optional(),
  linked_entity_type: z.enum(['bam_task', 'bond_deal', 'helpdesk_ticket']).optional(),
  linked_entity_id: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export default async function eventRoutes(fastify: FastifyInstance) {
  // GET /events
  fastify.get(
    '/events',
    { preHandler: [requireAuth, requireOrgRole('viewer'), fastify.requireCan('book.event.list')] },
    async (request, reply) => {
      const query = listQuerySchema.parse(request.query);
      const calendar_ids = query.calendar_ids?.split(',').filter(Boolean);
      const result = await eventService.listEvents({
        organization_id: request.user!.org_id,
        viewer_id: request.user!.id,
        calendar_ids,
        start_after: query.start_after,
        start_before: query.start_before,
        status: query.status,
        linked_entity_type: query.linked_entity_type,
        linked_entity_id: query.linked_entity_id,
        limit: query.limit,
        offset: query.offset,
      });
      return reply.send(result);
    },
  );

  // POST /events
  fastify.post(
    '/events',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      preHandler: [requireAuth, requireOrgRole('member'), fastify.requireCan('book.event.create'), requireScope('read_write')],
    },
    async (request, reply) => {
      const body = createEventSchema.parse(request.body);
      const event = await eventService.createEvent(
        body,
        request.user!.org_id,
        request.user!.id,
        isOrgAdminOrOwner(request.user),
      );
      // Fire-and-forget enriched Bolt event (Phase B / Tier 1)
      Promise.all([
        enrichEvent(event.id),
        loadActor(request.user!.id),
        loadOrg(request.user!.org_id),
      ])
        .then(([enriched, actor, org]) => {
          publishBoltEvent(
            'event.created',
            'book',
            {
              event: enriched ?? { id: event.id, title: event.title },
              actor,
              org,
            },
            request.user!.org_id,
            request.user!.id,
            'user',
          );
        })
        .catch(() => {});
      return reply.status(201).send({ data: event });
    },
  );

  // GET /events/:id
  fastify.get<{ Params: { id: string } }>(
    '/events/:id',
    { preHandler: [requireAuth, requireOrgRole('viewer'), fastify.requireCan('book.event.get')] },
    async (request, reply) => {
      const event = await eventService.getEvent(
        request.params.id,
        request.user!.org_id,
        request.user!.id,
      );
      return reply.send({ data: event });
    },
  );

  // PATCH /events/:id
  fastify.patch<{ Params: { id: string } }>(
    '/events/:id',
    { preHandler: [requireAuth, requireOrgRole('member'), fastify.requireCan('book.event.update'), requireScope('read_write')] },
    async (request, reply) => {
      const body = updateEventSchema.parse(request.body);
      const event = await eventService.updateEvent(
        request.params.id,
        request.user!.org_id,
        request.user!.id,
        body,
        isOrgAdminOrOwner(request.user),
      );
      // Fire-and-forget enriched Bolt event (Phase B / Tier 1)
      Promise.all([
        enrichEvent(event.id),
        loadActor(request.user!.id),
        loadOrg(request.user!.org_id),
      ])
        .then(([enriched, actor, org]) => {
          publishBoltEvent(
            'event.updated',
            'book',
            {
              event: enriched ?? { id: event.id, title: event.title },
              changes: body,
              actor,
              org,
            },
            request.user!.org_id,
            request.user!.id,
            'user',
          );
        })
        .catch(() => {});
      return reply.send({ data: event });
    },
  );

  // DELETE /events/:id
  fastify.delete<{ Params: { id: string } }>(
    '/events/:id',
    { preHandler: [requireAuth, requireOrgRole('member'), fastify.requireCan('book.event.delete'), requireScope('read_write')] },
    async (request, reply) => {
      const event = await eventService.deleteEvent(
        request.params.id,
        request.user!.org_id,
        request.user!.id,
        isOrgAdminOrOwner(request.user),
      );
      // deleteEvent is a soft-cancel: the row still exists with status set
      // to 'cancelled', so enriching after the call still yields the full
      // event context (title, attendees, organizer) plus the cancelled status.
      // Fire-and-forget enriched Bolt event (Phase B / Tier 1)
      Promise.all([
        enrichEvent(event.id),
        loadActor(request.user!.id),
        loadOrg(request.user!.org_id),
      ])
        .then(([enriched, actor, org]) => {
          publishBoltEvent(
            'event.cancelled',
            'book',
            {
              event: enriched ?? { id: event.id, title: event.title },
              actor,
              org,
            },
            request.user!.org_id,
            request.user!.id,
            'user',
          );
        })
        .catch(() => {});
      return reply.send({ data: event });
    },
  );

  // POST /events/:id/rsvp
  fastify.post<{ Params: { id: string } }>(
    '/events/:id/rsvp',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const body = rsvpSchema.parse(request.body);
      const attendee = await eventService.rsvpEvent(
        request.params.id,
        request.user!.org_id,
        request.user!.id,
        body.response_status,
      );
      // Fire-and-forget enriched Bolt event (Phase B / Tier 1)
      Promise.all([
        enrichEvent(request.params.id),
        loadActor(request.user!.id),
        loadOrg(request.user!.org_id),
      ])
        .then(([enriched, actor, org]) => {
          publishBoltEvent(
            'event.rsvp',
            'book',
            {
              event: enriched ?? { id: request.params.id },
              respondent: {
                user_id: request.user!.id,
                attendee_id: attendee.id,
                email: attendee.email,
                name: attendee.name ?? null,
              },
              response_status: body.response_status,
              actor,
              org,
            },
            request.user!.org_id,
            request.user!.id,
            'user',
          );
        })
        .catch(() => {});
      return reply.send({ data: attendee });
    },
  );
}
