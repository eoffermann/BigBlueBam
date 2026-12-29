import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { helpdeskSessions } from '../db/schema/helpdesk-sessions.js';
import { helpdeskUsers } from '../db/schema/helpdesk-users.js';
import { customerPortalOrg } from '../lib/customer-portal.js';

export interface HelpdeskUser {
  id: string;
  email: string;
  display_name: string;
  email_verified: boolean;
  is_active: boolean;
  /**
   * The portal (org) this customer belongs to and acts in. Null only for
   * customers created before org scoping; those act in no portal.
   */
  org_id: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    helpdeskUser: HelpdeskUser | null;
    helpdeskSessionId: string | null;
  }
}

async function helpdeskAuthPlugin(fastify: FastifyInstance) {
  fastify.decorateRequest('helpdeskUser', null);
  fastify.decorateRequest('helpdeskSessionId', null);

  fastify.addHook('preHandler', async (request: FastifyRequest) => {
    const sessionId = request.cookies?.helpdesk_session;
    if (!sessionId) return;

    const result = await db
      .select({
        session: helpdeskSessions,
        user: {
          id: helpdeskUsers.id,
          email: helpdeskUsers.email,
          display_name: helpdeskUsers.display_name,
          email_verified: helpdeskUsers.email_verified,
          is_active: helpdeskUsers.is_active,
          org_id: helpdeskUsers.org_id,
        },
      })
      .from(helpdeskSessions)
      .innerJoin(helpdeskUsers, eq(helpdeskSessions.user_id, helpdeskUsers.id))
      .where(eq(helpdeskSessions.id, sessionId))
      .limit(1);

    const row = result[0];
    if (row && new Date(row.session.expires_at) > new Date() && row.user.is_active) {
      request.helpdeskUser = row.user;
      request.helpdeskSessionId = sessionId;
    }
  });
}

export default fp(helpdeskAuthPlugin, {
  name: 'helpdesk-auth',
  dependencies: ['@fastify/cookie'],
});

/**
 * A signed-in customer, on any portal. Only for routes that act on the
 * session itself (logout), never on tickets or account data.
 */
export async function requireHelpdeskSession(request: FastifyRequest, reply: FastifyReply) {
  if (!request.helpdeskUser) {
    return reply.status(401).send({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Authentication required',
        details: [],
        request_id: request.id,
      },
    });
  }
}

/**
 * A signed-in customer acting on their own portal: 401 without a session,
 * 403 when the request names another org's portal (X-Org-Slug) or the
 * account has no portal (lib/customer-portal.ts).
 */
export async function requireHelpdeskAuth(request: FastifyRequest, reply: FastifyReply) {
  const user = request.helpdeskUser;
  if (!user) {
    return requireHelpdeskSession(request, reply);
  }
  const decision = customerPortalOrg(user, request.tenantContext?.orgId ?? null);
  if (!decision.ok) {
    return reply.status(decision.status).send({
      error: {
        code: decision.code,
        message: decision.message,
        details: [],
        request_id: request.id,
      },
    });
  }
}
