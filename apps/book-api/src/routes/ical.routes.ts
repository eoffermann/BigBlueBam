import type { FastifyInstance } from 'fastify';
import { requireAuth, requireScope } from '../plugins/auth.js';
import * as icalService from '../services/ical.service.js';
import { requireOrgRole } from '@bigbluebam/permissions';

export default async function icalRoutes(fastify: FastifyInstance) {
  // POST /calendars/:id/ical: generate an iCal feed token. Minting stores a
  // lasting feed credential, so a read-only API key may not do it.
  fastify.post<{ Params: { id: string } }>(
    '/calendars/:id/ical',
    {
      preHandler: [
        requireAuth,
        requireOrgRole('viewer'),
        fastify.requireCan('book.event.list'),
        requireScope('read_write'),
      ],
    },
    async (request, reply) => {
      const token = await icalService.generateIcalToken(
        request.params.id,
        request.user!.id,
        request.user!.org_id,
      );
      return reply.status(201).send({ data: token });
    },
  );

  // GET /calendars/:id/ical — get iCal feed (public, authenticated by token query param)
  // read-gate: public calendar feed for external calendar apps; the feed token is the credential
  fastify.get<{ Params: { id: string }; Querystring: { token?: string } }>(
    '/calendars/:id/ical',
    async (request, reply) => {
      const token = (request.query as { token?: string }).token;
      if (!token) {
        return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Token required' } });
      }

      const content = await icalService.getIcalFeed(token);
      return reply
        .type('text/calendar; charset=utf-8')
        .header('Content-Disposition', 'attachment; filename="calendar.ics"')
        .send(content);
    },
  );
}
