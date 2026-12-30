import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import * as orgService from '../services/org.service.js';
import { requireAuth, requireScope } from '../plugins/auth.js';
import { requireOrgAdmin } from '../middleware/require-org-admin.js';
import { shadowOnly } from '../middleware/dual-read.js';

/**
 * Pending org invitations for EXISTING accounts.
 *
 * Inviting an email that already has an account records an invitation
 * (POST /org/members/invite answers 202 with `pending: true`). The invitee
 * sees it under GET /me/org-invitations and accepts or declines it. Only
 * acceptance adds the org membership.
 *
 * Accept and decline must come from the invitee personally: a signed-in
 * session or device session of the invitee. API keys are refused (a key may
 * have been minted for the account by an org admin), and so is a SuperUser
 * impersonation session.
 */
export default async function orgInvitationRoutes(fastify: FastifyInstance) {
  const idParam = z.object({ id: z.string().uuid() });

  function refuseUnlessInviteePersonally(request: FastifyRequest, reply: FastifyReply): boolean {
    if (request.authMethod === 'api_key') {
      reply.status(403).send({
        error: {
          code: 'INVITEE_SIGN_IN_REQUIRED',
          message: 'Sign in to BigBlueBam as yourself to answer an invitation; API keys cannot.',
          details: [],
          request_id: request.id,
        },
      });
      return true;
    }
    if (request.isImpersonating) {
      reply.status(403).send({
        error: {
          code: 'INVITEE_SIGN_IN_REQUIRED',
          message: 'Invitations can only be answered by the invited person, not while impersonating.',
          details: [],
          request_id: request.id,
        },
      });
      return true;
    }
    return false;
  }

  const notFound = (request: FastifyRequest, reply: FastifyReply) =>
    reply.status(404).send({
      error: {
        code: 'NOT_FOUND',
        message: 'Invitation not found, expired, or already answered',
        details: [],
        request_id: request.id,
      },
    });

  // ── Invitee side ────────────────────────────────────────────────────────

  const emailNotVerified = (request: FastifyRequest, reply: FastifyReply, message: string) =>
    reply.status(403).send({
      error: {
        code: 'EMAIL_NOT_VERIFIED',
        message,
        details: [],
        request_id: request.id,
      },
    });

  // An account whose email is not confirmed sees no invitations and gets
  // `email_verification_required: true` so the page can offer a new link.
  fastify.get('/me/org-invitations', { preHandler: [requireAuth] }, async (request, reply) => {
    const verified = await orgService.accountEmailVerified(request.user!.id);
    if (!verified) {
      return reply.send({ data: [], email_verification_required: true });
    }
    const rows = await orgService.listMyOrgInvitations(request.user!.id);
    return reply.send({ data: rows, email_verification_required: false });
  });

  fastify.post<{ Params: { id: string } }>(
    '/me/org-invitations/:id/accept',
    { preHandler: [requireAuth], config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      if (refuseUnlessInviteePersonally(request, reply)) return;
      const { id } = idParam.parse(request.params);
      try {
        const result = await orgService.acceptOrgInvitation({
          invitationId: id,
          userId: request.user!.id,
        });
        request.log.info(
          {
            event: 'org.invitation_accepted',
            user_id: request.user!.id,
            org_id: result.org_id,
            invitation_id: id,
          },
          'Invitee accepted an org invitation',
        );
        return reply.send({ data: result });
      } catch (err) {
        if (err instanceof orgService.OrgInvitationNotFoundError) return notFound(request, reply);
        if (err instanceof orgService.InviteeEmailNotVerifiedError) {
          return emailNotVerified(request, reply, err.message);
        }
        throw err;
      }
    },
  );

  fastify.post<{ Params: { id: string } }>(
    '/me/org-invitations/:id/decline',
    { preHandler: [requireAuth], config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      if (refuseUnlessInviteePersonally(request, reply)) return;
      const { id } = idParam.parse(request.params);
      try {
        const result = await orgService.declineOrgInvitation({
          invitationId: id,
          userId: request.user!.id,
        });
        return reply.send({ data: { ...result, declined: true } });
      } catch (err) {
        if (err instanceof orgService.OrgInvitationNotFoundError) return notFound(request, reply);
        if (err instanceof orgService.InviteeEmailNotVerifiedError) {
          return emailNotVerified(request, reply, err.message);
        }
        throw err;
      }
    },
  );

  // ── Org admin side ──────────────────────────────────────────────────────

  fastify.get(
    '/org/invitations',
    { preHandler: [requireAuth, requireOrgAdmin, requireScope('admin'), shadowOnly('bam.org_member.invite')] },
    async (request, reply) => {
      const rows = await orgService.listPendingOrgInvitations(request.user!.org_id);
      return reply.send({ data: rows });
    },
  );

  fastify.delete<{ Params: { id: string } }>(
    '/org/invitations/:id',
    { preHandler: [requireAuth, requireOrgAdmin, requireScope('admin'), shadowOnly('bam.org_member.invite')] },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const removed = await orgService.revokeOrgInvitation(request.user!.org_id, id);
      if (!removed) return notFound(request, reply);
      return reply.send({ data: { success: true } });
    },
  );
}
