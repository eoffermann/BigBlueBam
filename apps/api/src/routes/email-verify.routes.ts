import type { FastifyInstance } from 'fastify';
import {
  findUserByVerificationToken,
  completeEmailVerification,
  deleteAllUserSessions,
} from '../services/superuser-users.service.js';
import { confirmAccountEmail } from '../services/auth.service.js';

const VERIFICATION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export default async function emailVerifyRoutes(fastify: FastifyInstance) {
  // ─── POST /auth/verify-email/:token ───────────────────────────────────────
  // Public endpoint. No auth required. Two kinds of token land here:
  //  - signup confirmation (pending_email NULL, email_verified false): mark
  //    the current address confirmed and clear the token.
  //  - email change (pending_email set): finalize the swap: promote
  //    pending_email to email, clear the token, mark email_verified=true,
  //    and invalidate all existing sessions (the user must log in with the
  //    new address).
  fastify.post<{ Params: { token: string } }>(
    '/auth/verify-email/:token',
    async (request, reply) => {
      const { token } = request.params;

      if (!token || typeof token !== 'string' || token.length < 16) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Verification token not found or expired',
            details: [],
            request_id: request.id,
          },
        });
      }

      const user = await findUserByVerificationToken(token);

      // Signup confirmation: no email change in flight, the token confirms
      // the account's current address.
      if (user && !user.pending_email && !user.email_verified) {
        if (
          user.email_verification_sent_at &&
          Date.now() - user.email_verification_sent_at.getTime() > VERIFICATION_TTL_MS
        ) {
          return reply.status(410).send({
            error: {
              code: 'TOKEN_EXPIRED',
              message: 'Verification token has expired',
              details: [],
              request_id: request.id,
            },
          });
        }
        await confirmAccountEmail(user.id);
        return reply.send({
          data: {
            email: user.email,
            verified: true,
            kind: 'signup',
          },
        });
      }

      if (!user || !user.pending_email) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Verification token not found or expired',
            details: [],
            request_id: request.id,
          },
        });
      }

      // TTL check
      if (user.email_verification_sent_at) {
        const sentAtMs = user.email_verification_sent_at.getTime();
        if (Date.now() - sentAtMs > VERIFICATION_TTL_MS) {
          return reply.status(410).send({
            error: {
              code: 'TOKEN_EXPIRED',
              message: 'Verification token has expired',
              details: [],
              request_id: request.id,
            },
          });
        }
      }

      const newEmail = user.pending_email;

      await completeEmailVerification(user.id, newEmail);
      // Invalidate all sessions for safety.
      await deleteAllUserSessions(user.id);

      return reply.send({
        data: {
          email: newEmail,
          verified: true,
          kind: 'change',
        },
      });
    },
  );
}
