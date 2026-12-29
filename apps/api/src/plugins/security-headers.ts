import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * BAM-007: security headers on every api response, registered as a global
 * onSend hook in server.ts. It runs after the route handler, so it decides
 * caching for every route: responses (user files from GET /files/* included)
 * are never stored by browsers or shared caches.
 */
export async function securityHeadersOnSend(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Cache-Control', 'no-store');
}
